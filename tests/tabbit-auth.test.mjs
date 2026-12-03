import test from "node:test"
import assert from "node:assert/strict"
import { recoverTabbitAuth, withTabbitAuthRecovery } from "../lib/tabbit-auth.mjs"

const auth = { type: "api", accountId: "xingchi", key: "old-test-token", metadata: { site: "https://xingchiapi.com", kind: "sub2api", source: "tabbit", access: "old-test-token" } }
const invalid = { outcome: "failed", message: "xingchiapi.com 的登录态失效了，需要重新登录：invalid refresh token" }
const diagnose = { ok: true, available: { tabs: [{ tabId: 17, url: "https://xingchiapi.com/dashboard" }] }, claimed: [], tasks: [] }
const options = { directory: "C:/fixture-magpie", accountKey: "auto-checkin", auth }

// Removing the site/source/auth gate must cause unwanted browser contact here.
test("unrelated sites, account sources and non-auth failures never contact Tabbit", async () => {
  let contacts = 0
  const recover = () => { contacts++; return { ok: false } }
  for (const candidate of [
    { ...auth, metadata: { ...auth.metadata, site: "https://other.example" } },
    { ...auth, metadata: { ...auth.metadata, source: "manual" } },
    { ...auth, site: "https://other.example" },
  ]) {
    const result = await withTabbitAuthRecovery({ ...options, auth: candidate, checkin: async () => invalid, recover })
    assert.equal(result, invalid)
  }
  for (const original of [{ outcome: "captcha", message: "login required" }, { outcome: "done" }, { outcome: "failed", message: "HTTP 500" }, { outcome: "failed", message: "network unavailable" }, { outcome: "ineligible", message: "forbidden" }]) {
    assert.equal(await withTabbitAuthRecovery({ ...options, checkin: async () => original, recover }), original)
  }
  assert.equal(contacts, 0)
})

// Omitting the fresh-file read or allowing recursive retries loses this contract.
test("auth failure rereads only the current account and retries exactly once", async () => {
  const fresh = { ...auth, key: "new-test-token" }
  let calls = 0
  const result = await withTabbitAuthRecovery({ ...options,
    checkin: async (current) => { calls++; assert.equal(current, calls === 1 ? auth : fresh); return calls === 1 ? invalid : { outcome: "claimed", credit: 300 } },
    recover: async () => ({ ok: true }), readAccount: () => fresh,
  })
  assert.equal(result.outcome, "claimed")
  assert.equal(calls, 2)
  calls = 0
  const failedAgain = await withTabbitAuthRecovery({ ...options, checkin: async () => { calls++; return invalid }, recover: async () => ({ ok: true }), readAccount: () => fresh })
  assert.equal(failedAgain, invalid)
  assert.equal(calls, 2)
})

test("unavailable browser preserves original result and thrown error with a safe explanation", async () => {
  let note
  assert.equal(await withTabbitAuthRecovery({ ...options, checkin: async () => invalid, recover: async () => ({ ok: false, message: "Tabbit 浏览器不可用，请登录星驰" }), onUnavailable: (message) => { note = message } }), invalid)
  assert.match(note, /Tabbit.*登录/)
  const original = Object.assign(new Error("invalid refresh token"), { kind: "auth" })
  await assert.rejects(withTabbitAuthRecovery({ ...options, checkin: async () => { throw original }, recover: async () => { throw new Error("do not expose runner stderr") }, onUnavailable: (message) => { note = message } }), (error) => error === original)
  assert.doesNotMatch(note, /stderr/)
})

test("only failed refresh errors for the original account trigger recovery", async () => {
  let contacts = 0
  const recover = () => { contacts++; return { ok: false } }
  for (const [accountKey, result] of [
    ["other-plugin-key", invalid],
    ["auto-checkin", { outcome: "claimed", message: "invalid refresh token" }],
    ["auto-checkin", { outcome: "failed", message: "unauthorized HTTP 401" }],
  ]) {
    assert.equal(await withTabbitAuthRecovery({ ...options, accountKey, checkin: async () => result, recover }), result)
  }
  assert.equal(contacts, 0)
})

// The fake runner replaces only external CLI calls; orchestration and generated program are real.
test("recovery claims only an available trusted tab and finishes only its own unique task", async () => {
  const calls = []
  const result = await recoverTabbitAuth({ ...options, runner: async (args, input, timeout) => {
    calls.push({ args, input, timeout })
    if (args[0] === "diagnose") return diagnose
    if (args[0] === "nodejs") return { status: "succeeded", result: { value: { saved: true } } }
    return { ok: true }
  } })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(calls.map((call) => call.args[0]), ["diagnose", "nodejs", "finish"])
  const run = calls[1]
  assert.ok(run.args.includes("tab:17"))
  assert.ok(run.args.includes("--claim"))
  const task = run.args[run.args.indexOf("--task") + 1]
  assert.match(task, /^tabbit-auth-recover-xingchiapi-com-/)
  assert.deepEqual(calls[2].args, ["finish", "--task", task])
  assert.ok(calls.every((call) => call.timeout > 0 && call.timeout <= 45000))
  assert.doesNotMatch(run.input, /old-test-token/)
  assert.doesNotMatch(JSON.stringify(run.args), /old-test-token/)
})

test("missing, claimed-only and wrong-origin tabs use a scratch page without claiming user tabs", async () => {
  for (const inventory of [
    { ...diagnose, available: { tabs: [] }, claimed: [{ tabId: 17, url: "https://xingchiapi.com/dashboard" }] },
    { ...diagnose, available: { tabs: [{ tabId: 17, url: "https://xingchiapi.com.evil/dashboard" }] } },
    { ...diagnose, available: { tabs: [{ tabId: 17, url: "http://xingchiapi.com/dashboard" }] } },
  ]) {
    const calls = []
    const result = await recoverTabbitAuth({ ...options, runner: async (args) => {
      calls.push(args)
      return args[0] === "diagnose" ? inventory : { status: "succeeded", result: { value: { saved: false } } }
    } })
    assert.equal(result.ok, false)
    assert.match(result.message, /Tabbit.*登录/)
    assert.deepEqual(calls.map((args) => args[0]), ["diagnose", "nodejs", "finish"])
    assert.equal(calls[1].includes("--claim"), false)
    assert.deepEqual(calls[2], ["finish", "--task", calls[1][2], "--discard"])
  }
})

test("failed browser execution is sanitized and releases the helper task", async () => {
  const calls = []
  const result = await recoverTabbitAuth({ ...options, runner: async (args) => {
    calls.push(args[0])
    if (args[0] === "diagnose") return diagnose
    throw new Error("SECRET test-only-token")
  } })
  assert.equal(result.ok, false)
  assert.doesNotMatch(JSON.stringify(result), /SECRET|test-only-token/)
  assert.deepEqual(calls, ["diagnose", "nodejs", "finish"])
})

// 第二个站点（福利站 / apikey.casa）也要能恢复，但页面查找、任务名都只能落在它自己身上。
const casaAuth = { type: "api", accountId: "casa", key: "old-test-token", metadata: { site: "https://apikey.casa", kind: "sub2api", source: "tabbit", access: "old-test-token" } }
const casaKey = "auto-checkin#casa01"

test("福利站账号用同一个恢复流程，只认它自己的域名", async () => {
  const calls = []
  const result = await recoverTabbitAuth({ ...options, accountKey: casaKey, auth: casaAuth, runner: async (args, input) => {
    calls.push({ args, input })
    if (args[0] === "diagnose") return { ...diagnose, available: { tabs: [{ tabId: 23, url: "https://apikey.casa/redeem" }] } }
    if (args[0] === "nodejs") return { status: "succeeded", result: { value: { saved: true } } }
    return { ok: true }
  } })
  assert.deepEqual(result, { ok: true })
  assert.ok(calls[1].args.includes("tab:23"))
  assert.ok(calls[1].args.includes("--claim"))
  const task = calls[1].args[calls[1].args.indexOf("--task") + 1]
  assert.match(task, /^tabbit-auth-recover-apikey-casa-/)
  assert.deepEqual(calls[2].args, ["finish", "--task", task])
  assert.match(calls[1].input, /https:\/\/apikey\.casa/)
  assert.doesNotMatch(calls[1].input, /xingchiapi/)
  assert.doesNotMatch(calls[1].input, /old-test-token/)
})

test("未登记域名即使挂着插件账号键也不会碰浏览器", async () => {
  let contacts = 0
  const runner = async () => { contacts++; return diagnose }
  for (const candidate of [
    { ...casaAuth, metadata: { ...casaAuth.metadata, site: "https://apikey.casa.evil" } },
    { ...casaAuth, metadata: { ...casaAuth.metadata, source: "manual" } },
    { ...casaAuth, site: "https://other.example" },
  ]) {
    assert.equal((await recoverTabbitAuth({ ...options, accountKey: casaKey, auth: candidate, runner })).ok, false)
  }
  assert.equal(contacts, 0)
})
