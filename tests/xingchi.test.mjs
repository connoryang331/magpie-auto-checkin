// 星驰 Sub2API：按真实状态字段识别，共用路径不能误认成 FreeAPI。
// 只替换外部 HTTP 边界，真实执行认站、状态判断、请求构造及结果归类。

import test from "node:test"
import assert from "node:assert/strict"

import { checkinSite } from "../lib/checkin.mjs"
import { fakeFetch } from "./helpers.mjs"

const SITE = "https://xingchiapi.com"
const AUTH = { access: "test-access-token", site: SITE }
const STATUS_URL = `${SITE}/api/v1/user/checkin?timezone=Asia%2FShanghai`
const CHECKIN_URL = `${SITE}/api/v1/user/checkin`
const envelope = (data) => ({ code: 0, data })
const publicSettings = {
  match: `${SITE}/api/v1/settings/public`,
  body: envelope({ site_name: "星驰" }),
}

// 日期和累计值是手工协议夹具；期望奖励取独立的 POST 夹具，不能误用 GET 的 amount。
const statusData = (overrides = {}) => ({
  enabled: true,
  amount: 300,
  claimed_today: false,
  today: "2026-11-20",
  last_checkin_date: "2026-11-19",
  total_count: 1,
  total_amount: 300,
  ...overrides,
})
const statusRoute = (data) => ({
  match: (url, init) => url === STATUS_URL && init.method === "GET",
  body: envelope(data),
})
const postRoute = {
  match: (url, init) => url === CHECKIN_URL && init.method === "POST",
  body: envelope({ status: "claimed", amount: 450 }),
}

// 捕捉缺失星驰指纹、错误时区、错误 POST 路径/请求体、遗漏登录头和奖励来源错误。
test("星驰：仅凭签到状态认站，未签时裸 POST 一次并使用本次奖励", async () => {
  const f = fakeFetch([statusRoute(statusData()), postRoute])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 450)
  const posts = f.calls.filter((call) => call.method === "POST")
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, CHECKIN_URL)
  assert.equal(posts[0].body, undefined)
  assert.equal(posts[0].headers["Content-Type"], undefined)
  assert.equal(posts[0].headers.Authorization, "Bearer test-access-token")
  assert.ok(f.calls.some((call) => call.method === "GET" && call.url === STATUS_URL))
  assert.ok(f.calls.every((call) => call.url.startsWith(`${SITE}/`)))
})

// 捕捉 claimed_today 未被读取而重复 POST。
test("星驰：claimed_today=true 报今日已签，不 POST", async () => {
  const f = fakeFetch([
    publicSettings,
    statusRoute(statusData({ claimed_today: true, last_checkin_date: "2026-11-20", total_count: 2, total_amount: 600 })),
    postRoute,
  ])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(result.credit, 300)
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 捕捉管理员开关被当成账号状态或被忽略。
test("星驰：enabled=false 报管理员关闭，不 POST", async () => {
  const f = fakeFetch([publicSettings, statusRoute(statusData({ enabled: false })), postRoute])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "inactive")
  assert.match(result.message, /没有开启签到/)
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
})

// 中性文案与保持未签的回读状态，保证必须识别协议 reason，不能靠文案或回读蒙对。
test("星驰：CHECKIN_ALREADY_CLAIMED 归今日已签，不重放 POST", async () => {
  const f = fakeFetch([
    publicSettings,
    statusRoute(statusData()),
    {
      match: postRoute.match,
      status: 409,
      body: { code: 409, reason: "CHECKIN_ALREADY_CLAIMED", message: "request rejected" },
    },
  ])
  const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

  assert.equal(result.outcome, "done")
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1)
})

// 捕捉 FreeAPI 先吃掉混合 schema，或星驰指纹接受冲突字段而误 POST。
for (const [name, fields] of [
  ["星驰已签、FreeAPI 未签", { claimed_today: true, checked_in_today: false }],
  ["星驰未签、FreeAPI 已签", { claimed_today: false, checked_in_today: true }],
  ["混合字段即使同为未签", { claimed_today: false, checked_in_today: false }],
]) {
  test(`共享路径：${name} 时不认领报文、不 POST`, async () => {
    const f = fakeFetch([publicSettings, statusRoute(statusData(fields)), postRoute])
    const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

    assert.equal(result.outcome, "inactive")
    assert.match(result.message, /没适配/)
    assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
  })
}

// 捕捉只凭路径、enabled 或 claimed_today 就接受未知/类型错误状态的宽松匹配。
for (const [name, data] of [
  ["只有开关与 claimed_today", { enabled: true, claimed_today: false }],
  ["claimed_today 不是布尔值", statusData({ claimed_today: "false" })],
  ["enabled 不是布尔值", statusData({ enabled: 1 })],
  ["amount 不是数字", statusData({ amount: "300" })],
  ["total_count 不是数字", statusData({ total_count: "1" })],
  ["total_amount 缺失", statusData({ total_amount: undefined })],
]) {
  test(`星驰：未知 schema（${name}）不 POST`, async () => {
    const f = fakeFetch([publicSettings, statusRoute(data), postRoute])
    const result = await checkinSite(SITE, AUTH, { fetchImpl: f })

    assert.equal(result.outcome, "inactive")
    assert.match(result.message, /没适配/)
    assert.equal(f.calls.filter((call) => call.method === "POST").length, 0)
  })
}
