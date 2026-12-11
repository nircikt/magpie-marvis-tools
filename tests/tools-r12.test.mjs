// tests/tools-r12.test.mjs —— 第十二轮 tools 域回归（全离线）。
//
// R12-T1  probe：SSE 业务拒绝帧带 model 字段时，必须先判业务码再取 model
//         （旧版先正则取 model → 上游拒绝被报成 ok:true 假 ✓）。
// R12-T2  probe：SSE error 信封（无顶层 code）同样是失败，不得因带 model 判成功。
// R12-T3  probe：bizCodeOf 的 String(code) 让 [0]/["200"] 冒充成功码 —— 坏形状必须拒。
// R12-T4  wallet：200 + 业务错误码 + data 不得当成功钱包（与 provider usage.mjs 同口径）。
// R12-T5  risk：timing 的 Number(null/true/[]/" ") 伪造 0 样本，拉低 p50/p95；
//         retryAfter 的 Number(true)=1 让布尔值冒充秒数。
// R12-T6  accounts：String(object/bool/array) 把坏凭据标 usable / hasKey，
//         accessToken 变成 "[object Object]" 会被拿去签名。
// R12-T7  合法形状不受影响（回归护栏）。
//
// 不发任何上游请求：fetch 全 mock；状态与凭据都是 mkdtemp 夹具；
// MARVIS_NATIVE_DIR 指向空临时目录（绝不碰真实 ~/.magpie-marvis-native）。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readMarvisAccounts, readMarvisRecords } from "../src/accounts.mjs"
import { executeRisk } from "../src/risk.mjs"
import { executeProbe } from "../src/probe.mjs"
import { executeQuota } from "../src/wallet.mjs"

const EMPTY_NATIVE = mkdtempSync(join(tmpdir(), "tmp-marvis-r12-native-"))
process.env.MARVIS_NATIVE_DIR = EMPTY_NATIVE
process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_QIMEI36 = "a".repeat(36)
process.env.MARVIS_USKEY_URL = ""
delete process.env.MARVIS_WS_MODE

const temps = [EMPTY_NATIVE]
process.on("exit", () => {
  for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch { /* already gone */ } }
})
function tmpDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-r12-${tag}-`))
  temps.push(d)
  return d
}
function writeAuth(dir, entries) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
}
const GOOD_OPENID = "openid-good-0001"
function goodAuth(extra = {}) {
  return {
    [`marvis#${GOOD_OPENID}`]: {
      type: "oauth",
      key: "access-token-good",
      refresh: "refresh-token-good",
      accountId: "QQ-A",
      metadata: { openid: GOOD_OPENID, guid: "guid-1", loginType: "1", nickname: "A" },
      ...extra,
    },
  }
}
function authDir(entries) {
  const d = tmpDir("auth")
  writeAuth(d, entries)
  return d
}
/** 假 marvis 源码目录：probe / wallet 惰性 import 的全部导出都在这里。 */
function stubMarvisDir() {
  const stub = tmpDir("stub")
  mkdirSync(join(stub, "src", "marvis"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"),
    `export const BASE="https://stub.example";
     export const BASE_V1="https://stub.example/v1";
     export const DISPLAY_BY_SLOT={"main-auto":"deepseek-v4-1-flash-261017"};
     export const expectedServedModel=(s)=>DISPLAY_BY_SLOT[s]??s;
     export const canonicalModelId=(m)=>m;
     export const isWsOnlySlot=()=>false;
     export const isUnavailableModel=()=>false;`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "protocol.mjs"),
    `export const llmHeaders=async()=>({});
     export const businessHeaders=()=>({});`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `export const directPost=async()=>{throw new Error('unused')};
     export const directFetch=async()=>{throw new Error('unused')};`, "utf8")
  return stub
}
/** SSE 响应：给定若干完整帧（每帧自带 data: 前缀与空行）。 */
function sseResponse(frames, status = 200) {
  const chunks = frames.map((f) => new TextEncoder().encode(f))
  let i = 0
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "text/event-stream" },
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
        cancel: async () => {},
      }),
    },
    text: async () => frames.join(""),
  }
}
function jsonArrayResponse(obj) {
  const chunks = [new TextEncoder().encode(JSON.stringify(obj))]
  let i = 0
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : null) },
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) },
    text: async () => JSON.stringify(obj),
  }
}
const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const SERVED = "deepseek-v4-1-flash-261017"

// ---------------- R12-T1 / T2：probe SSE 业务失败帧不得判 ok ----------------

test("R12-T1: SSE 业务拒绝帧（code 4100404）带 model 时不得报 ok:true", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  const fetchImpl = async () => sseResponse([frame({ code: 4100404, msg: "risk blocked", model: SERVED })])
  const r = await executeProbe(
    { model: "main-auto", acknowledge: true },
    { directory: dir },
    { marvisDir: stub, fetch: fetchImpl },
  )
  assert.notEqual(r.ok, true, `业务拒绝帧不得判成功：${JSON.stringify(r)}`)
  assert.equal(r.served, null, `拒绝帧不得给出 served：${JSON.stringify(r)}`)
  assert.ok(String(r.code ?? "").startsWith("http_200_biz_"), `要带业务码：${r.code}`)
})

test("R12-T2: SSE error 信封（无顶层 code）带 model 时同样不得报 ok:true", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  const fetchImpl = async () => sseResponse([
    frame({ error: { message: "model not found", code: "model_not_found" }, model: SERVED }),
  ])
  const r = await executeProbe(
    { model: "main-auto", acknowledge: true },
    { directory: dir },
    { marvisDir: stub, fetch: fetchImpl },
  )
  assert.notEqual(r.ok, true, `error 信封不得判成功：${JSON.stringify(r)}`)
  assert.equal(r.served, null)
})

test("R12-T2b: 正常成功帧（code 0 + choices + model）仍判 ok:true（回归护栏）", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  const fetchImpl = async () => sseResponse([
    frame({ code: 0, model: SERVED, choices: [{ index: 0, delta: { content: "hi" } }] }),
  ])
  const r = await executeProbe(
    { model: "main-auto", acknowledge: true },
    { directory: dir },
    { marvisDir: stub, fetch: fetchImpl },
  )
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.served, SERVED)
})

// ---------------- R12-T3：bizCodeOf 坏形状不得冒充成功码 ----------------

test("R12-T3: JSON 信封 code:[0] / code:['200'] 不得当成功（坏形状业务信封）", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  for (const badCode of [[0], ["200"], [], {}]) {
    const fetchImpl = async () => jsonArrayResponse({ code: badCode, model: SERVED })
    const r = await executeProbe(
      { model: "main-auto", acknowledge: true },
      { directory: dir },
      { marvisDir: stub, fetch: fetchImpl },
    )
    assert.notEqual(r.ok, true, `code=${JSON.stringify(badCode)} 不得判成功：${JSON.stringify(r)}`)
    assert.equal(r.served, null, `code=${JSON.stringify(badCode)} 不得给 served`)
  }
})

test("R12-T3b: 合法成功码 0 / '0' / 200 / '200' 仍放行（回归护栏）", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  for (const okCode of [0, "0", 200, "200"]) {
    const fetchImpl = async () => jsonArrayResponse({ code: okCode, model: SERVED })
    const r = await executeProbe(
      { model: "main-auto", acknowledge: true },
      { directory: dir },
      { marvisDir: stub, fetch: fetchImpl },
    )
    assert.equal(r.ok, true, `code=${JSON.stringify(okCode)} 应成功：${JSON.stringify(r)}`)
    assert.equal(r.served, SERVED)
  }
})

// ---------------- R12-T4：wallet 200 业务错误信封 ----------------

test("R12-T4: wallet 200 + code 4100404 + data 不得当成功钱包", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  // 覆盖 stub 的 directFetch：回 200 + 业务错误码 + 看似合法的钱包 data
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `export const directPost=async()=>{throw new Error('unused')};
     export const directFetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({
       code:4100404, msg:"login expired",
       data:{total_tokens:10000000, used_tokens:10, frozen_tokens:0, avail_tokens:9999990}
     })});`, "utf8")
  const r = await executeQuota({}, { directory: dir }, { marvisDir: stub })
  const row = r.accounts[0]
  assert.ok(row, JSON.stringify(r))
  assert.ok(row.error, `业务错误信封必须报错：${JSON.stringify(row)}`)
  assert.equal(row.avail, null, `不得给出可用额度：${JSON.stringify(row)}`)
  assert.ok(String(row.code ?? "").includes("4100404"), `要带上游业务码：${row.code}`)
})

test("R12-T4b: wallet code 0 + data 仍正常返回（回归护栏）", async () => {
  const dir = authDir(goodAuth())
  const stub = stubMarvisDir()
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `export const directPost=async()=>{throw new Error('unused')};
     export const directFetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({
       code:0, data:{total_tokens:1000, used_tokens:100, frozen_tokens:0, avail_tokens:900}
     })});`, "utf8")
  const r = await executeQuota({}, { directory: dir }, { marvisDir: stub })
  const row = r.accounts[0]
  assert.ok(!row.error, `成功信封不得报错：${JSON.stringify(row)}`)
  assert.equal(row.avail, 900)
  assert.equal(row.total, 1000)
  assert.equal(row.used, 100)
})

// ---------------- R12-T5：risk timing 不得伪造 0 样本 ----------------

test("R12-T5: timing 的 null/true/[]/空白 不得伪造 0 毫秒样本", async () => {
  const dir = tmpDir("timing")
  const recs = [
    { t: 1, total_ms: 500, ttfb_ms: 120, status: 200 },
    { t: 2, total_ms: null, ttfb_ms: null, status: 200 },
    { t: 3, total_ms: true, ttfb_ms: true, status: 200 },
    { t: 4, total_ms: [], ttfb_ms: [], status: 200 },
    { t: 5, total_ms: "   ", ttfb_ms: "", status: 200 },
  ]
  writeFileSync(join(dir, "timing.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")
  const r = await executeRisk({ limit: 50 }, {}, { nativeDir: dir })
  assert.equal(r.timing.sampled, 5)
  assert.equal(r.timing.p50_total_ms, 500, `只有 1 个合法样本，p50 必须是 500：${JSON.stringify(r.timing)}`)
  assert.equal(r.timing.p95_total_ms, 500)
  assert.equal(r.timing.p50_ttfb_ms, 120)
  assert.equal(r.timing.p95_ttfb_ms, 120)
})

test("R12-T5b: retryAfter 布尔/数组/空白不得冒充秒数", async () => {
  const dir = tmpDir("timing-retry")
  const recs = [
    { t: 1, total_ms: 10, ttfb_ms: 5, status: 200, retryAfter: true },
    { t: 2, total_ms: 10, ttfb_ms: 5, status: 200, retryAfter: [] },
    { t: 3, total_ms: 10, ttfb_ms: 5, status: 200, retryAfter: "  " },
  ]
  writeFileSync(join(dir, "timing.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")
  const r = await executeRisk({ limit: 50 }, {}, { nativeDir: dir })
  assert.equal(r.timing.retryAfter, null, `坏形状不得当 retryAfter：${JSON.stringify(r.timing.retryAfter)}`)
})

test("R12-T5c: 合法数字串 retryAfter 与耗时仍被采纳（回归护栏）", async () => {
  const dir = tmpDir("timing-ok")
  const recs = [
    { t: 1, total_ms: "300", ttfb_ms: "80", status: 200, retryAfter: "12" },
    { t: 2, total_ms: 500, ttfb_ms: 100, status: 200, retryAfter: 30 },
  ]
  writeFileSync(join(dir, "timing.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")
  const r = await executeRisk({ limit: 50 }, {}, { nativeDir: dir })
  // percentile 取 ceil(q*n)-1：n=2 时 p50=第 1 个（300）、p95=第 2 个（500）
  assert.equal(r.timing.p50_total_ms, 300)
  assert.equal(r.timing.p95_total_ms, 500)
  assert.equal(r.timing.p50_ttfb_ms, 80)
  assert.equal(r.timing.retryAfter, 30)
})

// ---------------- R12-T6：accounts 坏凭据形状 ----------------

test("R12-T6: key/access/openid 为对象/布尔/数组时不得标 usable，也不得进可用列表", () => {
  const dir = authDir({
    ...goodAuth(),
    "marvis#bad-obj": { type: "oauth", key: {}, metadata: { openid: "openid-bad-obj" } },
    "marvis#bad-bool": { type: "oauth", key: true, metadata: { openid: "openid-bad-bool" } },
    "marvis#bad-arr": { type: "oauth", access: [1, 2], metadata: { openid: "openid-bad-arr" } },
    "marvis#bad-openid": { type: "oauth", key: "tok", metadata: { openid: {} } },
    "marvis#bad-refresh": { type: "oauth", key: "tok", refresh: {}, metadata: { openid: "openid-bad-refresh" } },
  })
  const { list } = readMarvisAccounts(dir)
  // bad-refresh 的 key/openid 都是合法字符串 —— 它可用，只是 refresh 形状坏（hasRefresh:false）
  assert.deepEqual(
    list.map((a) => a.key).sort(),
    ["marvis#bad-refresh", `marvis#${GOOD_OPENID}`].sort(),
    `坏 key/access/openid 的槽位不得进可用列表：${JSON.stringify(list.map((a) => a.key))}`,
  )
  const good = list.find((a) => a.key === `marvis#${GOOD_OPENID}`)
  assert.equal(good.acct.accessToken, "access-token-good")
  assert.equal(list.find((a) => a.key === "marvis#bad-refresh").hasRefresh, false)
  for (const a of list) {
    assert.ok(!a.acct.accessToken.includes("[object Object]"), `令牌不得是对象字符串化：${a.key}`)
  }
  const recs = readMarvisRecords(dir).list
  const byKey = Object.fromEntries(recs.map((r) => [r.key, r]))
  assert.equal(byKey["marvis#bad-obj"].usable, false)
  assert.equal(byKey["marvis#bad-obj"].hasKey, false)
  assert.equal(byKey["marvis#bad-bool"].usable, false)
  assert.equal(byKey["marvis#bad-arr"].usable, false)
  assert.equal(byKey["marvis#bad-openid"].usable, false)
  assert.equal(byKey["marvis#bad-openid"].openidPresent, false)
  assert.equal(byKey["marvis#bad-refresh"].hasRefresh, false)
  assert.equal(byKey[`marvis#${GOOD_OPENID}`].usable, true)
})

test("R12-T7: 合法字符串凭据与数字 loginType 仍被接受（回归护栏）", () => {
  const dir = authDir({
    "marvis#num-login": {
      type: "oauth", key: "tok", refresh: "r",
      metadata: { openid: "openid-num", guid: "g", loginType: 1 },
    },
    "marvis": { type: "oauth", access: "legacy-tok", metadata: { openid: "openid-legacy" } },
  })
  const { list } = readMarvisAccounts(dir)
  assert.equal(list.length, 2, JSON.stringify(list.map((a) => a.key)))
  const num = list.find((a) => a.key === "marvis#num-login")
  assert.equal(num.acct.loginType, "1")
  assert.equal(num.hasRefresh, true)
  const legacy = list.find((a) => a.key === "marvis")
  assert.equal(legacy.acct.accessToken, "legacy-tok")
})