// 福利站（apikey.casa）：兑换页上的「每日签到」，reward + checked_in + date 指纹。
// 只替换外部 HTTP 边界，真实执行认站、状态判断、请求构造及结果归类。

import test from "node:test"
import assert from "node:assert/strict"

import { checkinSite } from "../lib/checkin.mjs"
import { fakeFetch } from "./helpers.mjs"

const SITE = "https://apikey.casa"
const AUTH = { access: "test-access-token", site: SITE }
const STATUS_URL = `${SITE}/api/v1/redeem/checkin?timezone=Asia%2FShanghai`
const CHECKIN_URL = `${SITE}/api/v1/redeem/checkin`
const envelope = (data) => ({ code: 0, message: "success", data })

const statusData = (overrides = {}) => ({ reward: 10, checked_in: false, date: "2026-11-24", ...overrides })
const statusRoute = (data) => ({
  match: (url, init) => url === STATUS_URL && init.method === "GET",
  body: envelope(data),
})
const postRoute = (data = { reward: 10, checked_in: true, date: "2026-11-24" }) => ({
  match: (url, init) => url === CHECKIN_URL && init.method === "POST",
  body: envelope(data),
})

// 捕捉缺失指纹、错误 POST 路径/请求体、遗漏登录头，或把奖励误取成 GET 里的值。
test("福利站：未签时裸 POST 一次，奖励取签到回包", async () => {
  const f = fakeFetch([statusRoute(statusData({ reward: 7 })), postRoute({ reward: 10, checked_in: true, date: "2026-11-24" })])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 10)
  const posts = f.calls.filter((call) => call.method === "POST")
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, CHECKIN_URL)
  assert.equal(posts[0].body, undefined)
  assert.equal(posts[0].headers["Content-Type"], undefined)
  assert.equal(posts[0].headers.Authorization, "Bearer test-access-token")
  assert.ok(f.calls.some((call) => call.method === "GET" && call.url === STATUS_URL))
  assert.ok(f.calls.every((call) => call.url.startsWith(`${SITE}/`)))
})

// 捕捉 checked_in 没被读而重复签到。
test("福利站：checked_in=true 报今日已签，不 POST", async () => {
  const f = fakeFetch([statusRoute(statusData({ checked_in: true })), postRoute()])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 奖励被设成 0 就是管理员关了签到（页面上叫“签到暂未开启”），不能去 POST。
test("福利站：reward=0 报管理员关闭，不 POST", async () => {
  const f = fakeFetch([statusRoute(statusData({ reward: 0 })), postRoute()])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "inactive")
  assert.match(result.message, /没有开启签到/)
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 签过之后管理员又把奖励清零：仍是“今日已签”，不能倒过来说成管理员关闭。
test("福利站：reward=0 但今天已签，仍报今日已签", async () => {
  const f = fakeFetch([statusRoute(statusData({ reward: 0, checked_in: true })), postRoute()])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 中性文案 + 未签回读状态：只能靠协议 reason 归到“今日已签”。
test("福利站：CHECKIN_ALREADY_DONE 归今日已签，不重放 POST", async () => {
  const f = fakeFetch([
    statusRoute(statusData()),
    {
      match: postRoute().match,
      status: 409,
      body: { code: 409, reason: "CHECKIN_ALREADY_DONE", message: "request rejected" },
    },
  ])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1)
})

// 捕捉只凭路径或 checked_in 就吃掉别家报文（这家的路径和别家不同，字段更不能混）。
for (const [name, data] of [
  ["混入 checked_in_today", statusData({ checked_in_today: false })],
  ["混入 claimed_today", statusData({ claimed_today: false })],
  ["混入 today_checked_in", statusData({ today_checked_in: false })],
  ["checked_in 不是布尔值", statusData({ checked_in: "true" })],
  ["reward 不是数字", statusData({ reward: "10" })],
  ["date 缺失", statusData({ date: undefined })],
  ["只剩 checked_in", { checked_in: false }],
]) {
  test(`福利站：未知 schema（${name}）不 POST`, async () => {
    const f = fakeFetch([statusRoute(data), postRoute()])
    const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

    assert.equal(result.outcome, "inactive")
    assert.match(result.message, /没适配/)
    assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
  })
}
