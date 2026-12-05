// APIFULI（apifuli.com）：兑换页签到，month 查询 + rewards[]/streak_day 指纹。
// 只替换外部 HTTP 边界，真实执行认站、状态判断、请求构造及结果归类。

import test from "node:test"
import assert from "node:assert/strict"

import { checkinSite } from "../lib/checkin.mjs"
import { fakeFetch, lastBody } from "./helpers.mjs"

const SITE = "https://apifuli.com"
const AUTH = { access: "test-access-token", site: SITE }
/** 北京时间年月：和适配里的 monthKey() 同一算法。 */
const month = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7)
const STATUS_URL = `${SITE}/api/v1/redeem/checkin?month=${month()}&page=1&page_size=1`
const CHECKIN_URL = `${SITE}/api/v1/redeem/checkin`
const envelope = (data) => ({ code: 0, message: "success", data })

const statusData = (overrides = {}) => ({
  enabled: true,
  checked_in: false,
  rewards: [50, 50, 50, 60, 60],
  reward: 50,
  date: "2026-12-05",
  streak_day: 1,
  consecutive_days: 1,
  month: month(),
  ...overrides,
})
const statusRoute = (data) => ({
  match: (url, init) => url === STATUS_URL && init.method === "GET",
  body: envelope(data),
})
const postRoute = (data = { reward: 60, checked_in: true, date: "2026-12-05", streak_day: 1 }) => ({
  match: (url, init) => url === CHECKIN_URL && init.method === "POST",
  body: envelope(data),
})

// 捕捉 month/page 查询串丢失（站点会当成“没给月份”）、POST 体没带 {}、奖励误取状态里的 reward。
test("APIFULI：未签时 POST 一次空对象，奖励取签到回包", async () => {
  const f = fakeFetch([statusRoute(statusData({ reward: 50 })), postRoute({ reward: 60, checked_in: true, date: "2026-12-05" })])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 60)
  const posts = f.calls.filter((call) => call.method === "POST")
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, CHECKIN_URL)
  assert.deepEqual(lastBody(f, "/api/v1/redeem/checkin"), {})
  assert.equal(posts[0].headers.Authorization, "Bearer test-access-token")
  assert.ok(f.calls.some((call) => call.method === "GET" && call.url === STATUS_URL))
  assert.ok(f.calls.every((call) => call.url.startsWith(`${SITE}/`)))
})

// 捕捉 checked_in 没被读而重复签到。
test("APIFULI：checked_in=true 报今日已签，不 POST", async () => {
  const f = fakeFetch([statusRoute(statusData({ checked_in: true, reward: 50 })), postRoute()])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(result.credit, 50)
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 重复签到时站点回 409 + 中文文案，只能靠协议 reason 归到“今日已签”。
test("APIFULI：CHECKIN_ALREADY_DONE 归今日已签，不重放 POST", async () => {
  const f = fakeFetch([
    statusRoute(statusData()),
    {
      match: postRoute().match,
      status: 409,
      body: { code: 409, reason: "CHECKIN_ALREADY_DONE", message: "今天已经签到" },
    },
  ])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1)
})

// enabled=false 是管理员把兑换页签到关了，不是账号问题。
test("APIFULI：enabled=false 报管理员关闭，不 POST", async () => {
  const f = fakeFetch([statusRoute(statusData({ enabled: false })), postRoute()])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "inactive")
  assert.match(result.message, /没有开启签到/)
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 这家和福利站共用 /api/v1/redeem/checkin，只能靠 rewards[]/streak_day 认出来；
// 指纹不全时不许硬发请求，免得把别家的签到发到它身上。
for (const [name, data] of [
  ["缺 rewards", statusData({ rewards: undefined })],
  ["rewards 不是数组", statusData({ rewards: 50 })],
  ["缺 streak_day", statusData({ streak_day: undefined })],
  ["streak_day 不是数字", statusData({ streak_day: "1" })],
  ["缺 date", statusData({ date: undefined })],
  ["混入 checked_in_today", statusData({ checked_in_today: false })],
  ["混入 claimed_today", statusData({ claimed_today: false })],
  ["混入 today_checked_in", statusData({ today_checked_in: false })],
  ["checked_in 不是布尔值", statusData({ checked_in: "true" })],
]) {
  test(`APIFULI：未知 schema（${name}）不 POST`, async () => {
    const f = fakeFetch([statusRoute(data), postRoute()])
    const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

    assert.equal(result.outcome, "inactive")
    assert.match(result.message, /没适配/)
    assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
  })
}
