// OmniAI（sub.omniai.cc）：站点是 sub2api，但签到接口不走标准路径。
//
// 状态 GET /api/checkin/status?timezone=…，签到 POST /api/checkin；
// 重复签到回 HTTP 409 + {code:409, message:"今日已签到…"}，要按 done 处理。

import test from "node:test"
import assert from "node:assert/strict"

import { checkinSite, detectSite } from "../lib/checkin.mjs"
import { fakeFetch } from "./helpers.mjs"

/** 只数发到这条路径的 POST：/api/checkin/status 是同前缀的 GET，不能混进来。 */
const postsTo = (f, path) => (f.calls ?? []).filter((c) => c.method === "POST" && c.path.split("?")[0] === path).length

const SITE = "https://sub.omniai.cc"

const publicSettings = {
  match: (url) => url.includes("/api/v1/settings/public"),
  body: { code: 0, message: "success", data: { site_name: "OmniAI" } },
}

const statusRoute = (data) => ({
  match: (url, init) => url.includes("/api/checkin/status") && String(init?.method ?? "GET").toUpperCase() === "GET",
  body: { code: 0, data },
})

const checkinRoute = (hit) => ({
  match: (url, init) => url.endsWith("/api/checkin") && String(init?.method ?? "GET").toUpperCase() === "POST",
  ...hit,
})

const baseState = {
  balance: "9098.45902880",
  amount: "288.00000000",
  base_amount: "288.00000000",
  increment: "10",
  enabled: true,
  checked_in: false,
  can_checkin: true,
  period_key: "2026-12-03",
  streak: 1,
  month_total: "288.00000000",
}

test("认站点：OmniAI 仍按 sub2api 认出来", async () => {
  const f = fakeFetch([publicSettings])
  const d = await detectSite(SITE, { fetchImpl: f })
  assert.equal(d.kind, "sub2api")
})

test("今天已经签过：直接报已签到，不再发 POST", async () => {
  const f = fakeFetch([publicSettings, statusRoute({ ...baseState, checked_in: true, can_checkin: false })])
  const r = await checkinSite(SITE, { key: "tok" }, { fetchImpl: f })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 288)
  assert.equal(postsTo(f, "/api/checkin"), 0)
})

test("签到成功：POST /api/checkin，拿回奖励和 streak", async () => {
  const f = fakeFetch([
    publicSettings,
    statusRoute(baseState),
    checkinRoute({ body: { code: 0, message: "success", data: { amount: "288.00000000", balance: "9386.45902880", streak: 2 } } }),
  ])
  const r = await checkinSite(SITE, { key: "tok" }, { fetchImpl: f })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 288)
  assert.equal(r.streak, 2)
  assert.equal(postsTo(f, "/api/checkin"), 1)
})

test("重复签到回 409：按已签到处理，不报失败", async () => {
  const f = fakeFetch([
    publicSettings,
    statusRoute(baseState),
    checkinRoute({ status: 409, body: { code: 409, message: "今日已签到，请在下次北京时间 00:00 后再来" } }),
  ])
  const r = await checkinSite(SITE, { key: "tok" }, { fetchImpl: f })
  assert.equal(r.outcome, "done")
})

test("管理员关掉签到：报 inactive，不发 POST", async () => {
  const f = fakeFetch([publicSettings, statusRoute({ ...baseState, enabled: false })])
  const r = await checkinSite(SITE, { key: "tok" }, { fetchImpl: f })
  assert.equal(r.outcome, "inactive")
  assert.equal(postsTo(f, "/api/checkin"), 0)
})
