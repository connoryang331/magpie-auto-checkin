// Narrow, opt-in-by-provenance recovery for accounts the user imported from
// Tabbit. Credentials remain in the browser-owned Node process and the existing
// safe store.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { asRecord } from "./core.mjs"

// Only sites whose accounts this user actually imported from Tabbit. Anything
// else keeps the site's original failure and never touches the browser.
const SITES = { "https://xingchiapi.com": "sub2api", "https://apikey.casa": "sub2api", "https://freegg.app": "new-api" }
const UNAVAILABLE = "Tabbit 浏览器不可用或网页登录已失效；请在 Tabbit 重新登录该站点后重试"

const trimSite = (value) => String(value ?? "").trim().replace(/\/+$/, "")

function trustedSite(auth, accountKey) {
  const key = String(accountKey ?? "").trim()
  if (key !== "auto-checkin" && !key.startsWith("auto-checkin#")) return ""
  const meta = asRecord(auth?.metadata)
  const site = trimSite(meta?.site)
  if (!Object.hasOwn(SITES, site)) return ""
  if (meta?.source !== "tabbit" || meta?.kind !== SITES[site]) return ""
  const recordSite = trimSite(auth?.site)
  if (recordSite && recordSite !== site) return ""
  return site
}

function eligible(auth, accountKey) {
  return Boolean(trustedSite(auth, accountKey))
}

function authFailure(value, auth) {
  const text = String(value?.message ?? "")
  if (auth?.metadata?.site === "https://freegg.app") {
    return value?.kind === "auth" || /HTTP 401|invalid access token|不认这个访问令牌/i.test(text)
  }
  return /invalid refresh token/i.test(text) || (value?.kind === "auth" && /refresh/i.test(text))
}

// Keep the original result/error when recovery is unavailable; callers may explain
// the static guidance separately without replacing the site's original failure.
export async function withTabbitAuthRecovery({ directory, accountKey, auth, checkin, readAccount, recover = recoverTabbitAuth, onUnavailable }) {
  let original
  let thrown = false
  try {
    original = await checkin(auth)
  } catch (error) {
    original = error
    thrown = true
  }
  if (eligible(auth, accountKey) && (thrown || original?.outcome === "failed") && authFailure(original, auth)) {
    let recovery
    try {
      recovery = await recover({ directory, accountKey, auth })
    } catch {
      recovery = { ok: false, message: UNAVAILABLE }
    }
    if (recovery?.ok === true) {
      const fresh = readAccount?.()
      if (eligible(fresh, accountKey) && fresh.accountId === auth.accountId) return checkin(fresh)
    }
    try { await onUnavailable?.(recovery?.message || UNAVAILABLE) } catch {}
  }
  if (thrown) throw original
  return original
}

// This function is serialized to stdin, never a file or an argument. Its return
// value contains a single boolean; errors are reduced before reaching the CLI.
async function browserRecovery(directory, accountKey, storeUrl, scratch, site) {
  let closeScratch = false
  try {
    if (scratch) {
      if (page.url() !== "about:blank") return { saved: false }
      closeScratch = true
    }
    const fs = await import("node:fs")
    const path = await import("node:path")
    const os = await import("node:os")
    const { authFilePath, putAuthAccount } = await import(storeUrl)
    const targetDirectory = directory || path.join(os.homedir(), ".config", "magpie")
    const file = authFilePath(targetDirectory)
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"))?.[accountKey]
    const norm = (value) => String(value ?? "").replace(/\/+$/, "")
    const trusted = (a) =>
      (accountKey === "auto-checkin" || accountKey.startsWith("auto-checkin#")) &&
      norm(a?.metadata?.site) === site && a.metadata.source === "tabbit" && a.metadata.kind === (site === "https://freegg.app" ? "new-api" : "sub2api") &&
      (!a.site || norm(a.site) === site)
    const current = read()
    if (!trusted(current)) return { saved: false }
    const snapshot = JSON.stringify(current)
    if (site === "https://freegg.app") {
      // Let the page perform its normal session refresh, including Origin/CSRF handling.
      // A raw BrowserContext POST is rejected by FreeGG; no PAT is created here.
      const refreshed = page.waitForResponse((response) =>
        response.url() === site + "/api/user/auth/refresh" && response.request().method() === "POST",
        { timeout: 18000 })
      refreshed.catch(() => {})
      if (closeScratch) await page.goto(site + "/dashboard/models", { waitUntil: "domcontentloaded", timeout: 15000 })
      else {
        if (!page.url().startsWith(site + "/")) return { saved: false }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 15000 })
      }
      const response = await refreshed
      if (!response.ok() || !page.url().startsWith(site + "/")) return { saved: false }
      const body = await response.json()
      const access = String(body?.data?.access_token || body?.access_token || "").trim()
      const claims = (token) => {
        try { return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")) } catch { return {} }
      }
      const previous = claims(current.key)
      const fresh = claims(access)
      const expires = Number(fresh.exp) * 1000
      if (body?.success === false || !access || !previous.sub || fresh.sub !== previous.sub || !Number.isFinite(expires) || expires <= Date.now() + 60000) return { saved: false }
      const validated = await context.request.get(site + "/api/user/self", {
        headers: { Authorization: "Bearer " + access }, maxRedirects: 0, timeout: 10000,
      })
      const self = await validated.json()
      if (!validated.ok() || self?.success === false || !self?.data || !page.url().startsWith(site + "/")) return { saved: false }
      const latest = read()
      if (!trusted(latest) || JSON.stringify(latest) !== snapshot) return { saved: false }
      return { saved: putAuthAccount(targetDirectory, accountKey, {
        ...latest, key: access, metadata: { ...latest.metadata, expires },
      }) === true }
    }
    if (closeScratch) await page.goto(`${site}/dashboard`, { waitUntil: "domcontentloaded", timeout: 15000 })
    if (!page.url().startsWith(`${site}/`)) return { saved: false }
    const origin = new URL(site).origin
    const credentials = await page.evaluate(async (expectedOrigin) => {
      try {
        if (location.origin !== expectedOrigin) return null
        const access = localStorage.getItem("auth_token")?.trim()
        const refresh = localStorage.getItem("refresh_token")?.trim()
        const expires = Number(localStorage.getItem("token_expires_at"))
        // Avoid immediately retrying the same broken refresh path on near-expiry tokens.
        if (!access || !refresh || !Number.isFinite(expires) || expires <= Date.now() + 300000) return null
        const response = await fetch(`${expectedOrigin}/api/v1/auth/me`, {
          method: "GET", headers: { Authorization: `Bearer ${access}` }, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10000),
        })
        const body = await response.json()
        if (!response.ok || body?.code !== 0 || location.origin !== expectedOrigin) return null
        // Refuse a login rotation while validation was in flight.
        if (access !== localStorage.getItem("auth_token")?.trim() || refresh !== localStorage.getItem("refresh_token")?.trim()) return null
        return { access, refresh, expires }
      } catch { return null }
    }, origin)
    if (!credentials) return { saved: false }
    const latest = read()
    if (!trusted(latest) || JSON.stringify(latest) !== snapshot) return { saved: false }
    const saved = putAuthAccount(targetDirectory, accountKey, {
      ...latest, key: credentials.access,
      metadata: { ...latest.metadata, access: credentials.access, refresh: credentials.refresh, expires: credentials.expires },
    })
    return { saved: saved === true }
  } catch { return { saved: false } }
  finally {
    if (closeScratch) { try { await page.close({ runBeforeUnload: false }) } catch {} }
  }
}

function runTabbit(args, input = "", timeout = 10000) {
  const launcher = process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Tabbit", "LocalAgent", "bin", "tabbit-cli.exe")
    : path.join(os.homedir(), ".local", "bin", "tabbit-cli")
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    let output = ""
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      error ? reject(new Error("Tabbit unavailable")) : resolve(value)
    }
    const timer = setTimeout(() => { child.kill(); finish(true) }, timeout)
    child.on("error", () => finish(true))
    child.stdin.on("error", () => finish(true))
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8")
      if (output.length > 131072) { child.kill(); finish(true) }
    })
    // Consume without buffering or forwarding: CLI failures may contain sensitive details.
    child.stderr.on("data", () => {})
    child.on("close", (code) => {
      if (code !== 0) return finish(true)
      try { finish(false, JSON.parse(output)) } catch { finish(true) }
    })
    child.stdin.end(input, "utf8")
  })
}

export async function recoverTabbitAuth({ directory, accountKey, auth, runner = runTabbit }) {
  const site = trustedSite(auth, accountKey)
  if (!site) return { ok: false, message: UNAVAILABLE }
  const deadline = Date.now() + 45000
  // A per-site task name keeps concurrent recoveries from sharing one Tabbit task.
  const task = `tabbit-auth-recover-${new URL(site).hostname.replace(/[^a-z0-9]+/gi, "-")}-${randomUUID()}`
  let finishArgs
  try {
    const inventory = await runner(["diagnose"], "", 8000)
    if (inventory?.ok !== true) return { ok: false, message: UNAVAILABLE }
    const tab = inventory.available?.tabs?.find((item) => typeof item.url === "string" && item.url.startsWith(`${site}/`) && Number.isSafeInteger(item.tabId))
    const timeout = Math.min(32000, deadline - Date.now() - 5000)
    if (timeout <= 1000) return { ok: false, message: UNAVAILABLE }
    const program = `return await (${browserRecovery.toString()})(${JSON.stringify(directory || "")}, ${JSON.stringify(accountKey)}, ${JSON.stringify(new URL("./store.mjs", import.meta.url).href)}, ${!tab}, ${JSON.stringify(site)});`
    const claim = tab ? ["--claim", `tab:${tab.tabId}`] : []
    finishArgs = ["finish", "--task", task, ...(tab ? [] : ["--discard"])]
    const response = await runner(["nodejs", "--task", task, "--request-id", randomUUID(), ...claim, "--timeout-ms", String(timeout - 1000)], program, timeout)
    if (response?.status === "succeeded" && response.result?.value?.saved === true) return { ok: true }
    return { ok: false, message: UNAVAILABLE }
  } catch {
    return { ok: false, message: UNAVAILABLE }
  } finally {
    if (finishArgs) {
      const timeout = Math.min(5000, deadline - Date.now())
      if (timeout > 0) {
        try { await runner(finishArgs, "", timeout) } catch {}
      }
    }
  }
}
