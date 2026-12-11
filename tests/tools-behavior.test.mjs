// tests/tools-behavior.test.mjs —— magpie-marvis-tools 全离线行为验证
//
// 全部离线：fetch 一律 mock，绝不发真实上游请求；risk 状态用 mkdtemp 造假文件。
// 覆盖：① 工厂/入口形状（只导出一个函数、三个工具的 args JSON Schema）
//       ② marvis_quota（mock fetch 钱包响应、账号筛选、错误不拖死、令牌不外泄）
//       ③ marvis_risk_status（mkdtemp 造 breaker/openclaw/timing，p50/p95/错误分布）
//       ④ marvis_probe（mock fetch 流式首帧、acknowledge 必填、WS-only 不发请求、abort 透传）

import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import * as entry from "../index.mjs"
import { maskId } from "../src/accounts.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const MARVIS_ROOT = join(HERE, "..", "..", "magpie-marvis")

/** 探针要 native SDK 现签 uskey；测试改走随机兜底 + 假 qimei，全程不碰 DLL、不出网。
 *  必须在任何 marvis 模块被动态 import 之前设好（fingerprint.mjs 在加载时定型 NATIVE_DIR）。 */
const EMPTY_NATIVE = mkdtempSync(join(tmpdir(), "tmp-marvis-tools-native-"))
process.env.MARVIS_NATIVE_DIR = EMPTY_NATIVE
process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_QIMEI36 = "a".repeat(36)
process.env.MARVIS_USKEY_URL = ""
delete process.env.MARVIS_WS_MODE

after(() => rmSync(EMPTY_NATIVE, { recursive: true, force: true }))

function tmpDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-tools-${tag}-`))
  t0.push(d)
  return d
}
const t0 = []
process.on("exit", () => {
  for (const d of t0) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* 已清理 */
    }
  }
})

/** 构造一个只会被 mock 的 fetch 计数/记录器 */
function mockFetch(handler) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init)
  }
  fn.calls = calls
  return fn
}

// ───────────────────────── ① 入口形状 + args schema ─────────────────────────
test("入口只导出一个函数，且返回 {tool:{marvis_quota,marvis_risk_status,marvis_probe,marvis_login_status}}", async () => {
  const fns = Object.values(entry).filter((v) => typeof v === "function")
  assert.equal(fns.length, 1, "入口必须只导出一个工厂（多导出会被当第二个插件）")
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
  assert.ok(plugin && plugin.tool && typeof plugin.tool === "object", "返回 {tool:{...}}")
  const names = Object.keys(plugin.tool).sort()
  assert.deepEqual(names, ["marvis_login_status", "marvis_probe", "marvis_quota", "marvis_risk_status"])
  for (const name of names) {
    const t = plugin.tool[name]
    assert.equal(typeof t.description, "string", `${name} 要有 description`)
    assert.ok(t.description.trim().length > 0)
    assert.equal(typeof t.execute, "function", `${name} 要有 execute`)
    assert.equal(t.args.type, "object", `${name}.args 是 JSON Schema 对象`)
    assert.equal(t.args.additionalProperties, false, `${name}.args 要 additionalProperties:false`)
    assert.ok(t.args.properties && typeof t.args.properties === "object")
    assert.ok(Array.isArray(t.args.required), `${name}.args.required 是数组`)
  }
  // 工具名符合宿主正则
  for (const name of names) assert.match(name, /^[A-Za-z0-9_-]{1,48}$/)
})

test("marvis_probe 的 args：model 必填、acknowledge 必填且 const:true", async () => {
  const plugin = await entry.MarvisToolsPlugin({}, {})
  const a = plugin.tool.marvis_probe.args
  assert.deepEqual([...a.required].sort(), ["acknowledge", "model"])
  assert.equal(a.properties.acknowledge.type, "boolean")
  assert.equal(a.properties.acknowledge.const, true)
  const desc = plugin.tool.marvis_probe.description
  assert.ok(desc.includes("真实上游请求"), "description 要写明消耗一次真实上游请求")
  assert.ok(desc.includes("WS-only") || desc.includes("relay"), "description 要写明 WS-only 槽走 relay")
})

test("marvis_risk_status 的 args：limit 是 1..200 的整数（可省略）", async () => {
  const plugin = await entry.MarvisToolsPlugin({}, {})
  const p = plugin.tool.marvis_risk_status.args.properties.limit
  assert.equal(p.type, "integer")
  assert.equal(p.minimum, 1)
  assert.equal(p.maximum, 200)
  assert.deepEqual(plugin.tool.marvis_risk_status.args.required, [])
})

// ───────────────────────── ② marvis_quota ─────────────────────────
function writeAuth(dir, entries) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
}

test("marvis_quota：mock fetch 返回钱包，按账号给出 {displayName,avail,total,frozen}，令牌不外泄", async () => {
  const dir = tmpDir("auth")
  writeAuth(dir, {
    "marvis#aaa": { accountId: "Alice", access: "TOKEN-a", metadata: { openid: "openidA0123456789", guid: "g1", loginType: "1" } },
    "marvis#bbb": { accountId: "Bob", access: "TOKEN-b", metadata: { openid: "openidB9876543210", guid: "g2", loginType: "2" } },
    "other#x": { access: "TOKEN-x", metadata: { openid: "oidX" } },
  })
  const seen = []
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { total_tokens: "10000000", used_tokens: "0", frozen_tokens: "0", avail_tokens: "10000000" } }),
    }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.count, 2, "只统计 marvis# 账号")
    assert.deepEqual(out.accounts.map((a) => a.displayName).sort(), ["Alice", "Bob"])
    for (const a of out.accounts) {
      assert.equal(a.total, 10_000_000)
      assert.equal(a.avail, 10_000_000)
      assert.equal(a.frozen, 0)
    }
    assert.equal(seen.length, 2, "每个账号一次钱包请求")
    assert.ok(seen.every((c) => c.url.endsWith("/v3/marvis_get_wallet")), "端点与 usage.mjs 一致")
    const dump = JSON.stringify(out)
    assert.ok(!dump.includes("TOKEN-a") && !dump.includes("TOKEN-b") && !dump.includes("TOKEN-x"), "令牌不进返回值")
    assert.ok(!dump.includes("openidA0123456789") && !dump.includes("openidB9876543210"), "长 openid 只以脱敏标签出现")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("marvis_quota：account 过滤 + 单账号失败不拖死整次", async () => {
  const dir = tmpDir("auth2")
  writeAuth(dir, {
    "marvis#a": { accountId: "Alice", access: "TOKEN-a", metadata: { openid: "openidA" } },
    "marvis#b": { accountId: "Bob", access: "TOKEN-b", metadata: { openid: "openidB" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    if (n === 1) throw new Error("ECONNRESET")
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "5", used_tokens: "2", avail_tokens: "3" } }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const one = await plugin.tool.marvis_quota.execute({ account: "Alice" }, { directory: dir })
    assert.equal(one.count, 1, "按账号筛选")
  } finally {
    globalThis.fetch = realFetch
  }
  // 全量：第一个失败只写 error 字段，第二个照常
  const realFetch2 = globalThis.fetch
  n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    if (n === 1) throw new Error("ECONNRESET")
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "5", used_tokens: "2", avail_tokens: "3" } }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.count, 2)
    const bad = out.accounts.find((a) => a.error)
    const good = out.accounts.find((a) => !a.error)
    assert.ok(bad && good, "一个失败、一个成功")
    assert.equal(good.avail, 3)
  } finally {
    globalThis.fetch = realFetch2
  }
})

// ───────────────────────── ③ marvis_risk_status ─────────────────────────
function writeRisk(dir, { breaker, openclaw, timingLines }) {
  mkdirSync(dir, { recursive: true })
  if (breaker !== undefined) writeFileSync(join(dir, "breaker-state.json"), JSON.stringify(breaker), "utf8")
  if (openclaw !== undefined) writeFileSync(join(dir, "openclaw.json"), JSON.stringify(openclaw), "utf8")
  if (timingLines !== undefined) writeFileSync(join(dir, "timing.jsonl"), timingLines.join("\n") + "\n", "utf8")
}

test("marvis_risk_status：熔断桶状态/退避 + 模式/preskip + 节奏 + timing p50/p95/错误分布", async () => {
  const dir = tmpDir("risk")
  const now = Date.now()
  writeRisk(dir, {
    breaker: {
      version: 2,
      accounts: {
        openA: { consecutiveOpens: 0, openedAt: now - 60_000, failures: 5, label: "AA01…0001" },
        halfB: { consecutiveOpens: 1, openedAt: now - 4_000_000, failures: 5, label: "BB02…0002" },
        closedC: { consecutiveOpens: 0, openedAt: 0, failures: 1, label: "CC03…0003" },
      },
    },
    openclaw: { mode: "relay", relayUrl: "ws://127.0.0.1:10123/" },
    timingLines: Array.from({ length: 60 }, (_, k) => {
      const i = k + 1
      const err = i >= 56
      return JSON.stringify({
        t: new Date(now - (60 - i) * 1000).toISOString(),
        model: "main-auto",
        status: err ? 404 : 200,
        stream: false,
        pacing_ms: 0,
        upstream_ms: i,
        ttfb_ms: i - 1,
        total_ms: i,
        in_bytes: null,
        out_bytes: null,
        err_type: err ? "boom" : "",
      })
    }),
  })
  delete process.env.MARVIS_WS_MODE
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({ limit: 50 }, {})

  assert.equal(out.network, false, "零网络")
  assert.equal(out.breaker.anyOpen, true)
  assert.equal(out.breaker.openBuckets, 1)
  const byBucket = Object.fromEntries(out.breaker.buckets.map((b) => [b.bucket, b]))
  assert.equal(byBucket.openA.state, "open")
  assert.ok(byBucket.openA.retryAfterMs > 0, "open 桶有剩余冷却")
  assert.equal(byBucket.halfB.state, "half-open")
  assert.equal(byBucket.halfB.retryAfterMs, 0)
  assert.equal(byBucket.closedC.state, "closed")

  assert.equal(out.transport.mode, "relay")
  assert.equal(out.transport.fileMode, "relay")
  assert.equal(out.transport.wsOnlyPreskip, true, "默认开启 WS-only 预分流")
  assert.deepEqual(out.transport.wsOnlySlots, ["claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4"])

  assert.deepEqual(out.pacing, { minMs: 800, jitterMs: 400, idleMs: 1600, scope: "account" })

  assert.equal(out.timing.sampled, 50, "只取最近 50 条")
  assert.equal(out.timing.p50_total_ms, 35, "最近 50 条 total 11..60 的 p50")
  assert.equal(out.timing.p95_total_ms, 58, "p95")
  assert.equal(out.timing.p50_ttfb_ms, 34)
  assert.equal(out.timing.errors, 5)
  assert.equal(out.timing.errorRate, 10)
  assert.equal(out.timing.byType.boom, 5)
  assert.equal(out.timing.byStatus["404"], 5)
})

test("marvis_risk_status：v1 扁平 breaker 兼容 + 缺文件不崩", async () => {
  const dir = tmpDir("risk-v1")
  writeRisk(dir, { breaker: { consecutiveOpens: 0, openedAt: 0, failures: 3 } })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  assert.equal(out.breaker.buckets.length, 1)
  assert.equal(out.breaker.buckets[0].bucket, "*")
  assert.equal(out.breaker.buckets[0].state, "closed")
  assert.equal(out.timing.sampled, 0, "无 timing.jsonl 时统计为 0")
  assert.equal(out.transport.mode, "auto", "无 openclaw.json 且无 env 时按 auto")
})

test("marvis_risk_status：MARVIS_NATIVE_DIR 未设时回落到 ~/.magpie-marvis-native（形状不崩）", async () => {
  const saved = process.env.MARVIS_NATIVE_DIR
  delete process.env.MARVIS_NATIVE_DIR
  try {
    const plugin = await entry.MarvisToolsPlugin({}, {})
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.ok(String(out.dir).endsWith(".magpie-marvis-native") || out.dir.includes("magpie-marvis-native"))
    assert.equal(out.network, false)
  } finally {
    process.env.MARVIS_NATIVE_DIR = saved
  }
})

// ───────────────────────── ④ marvis_probe ─────────────────────────
function writeProbeAuth(dir) {
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
}

/** 流式首帧 mock：只喂一段含 model 的 SSE 文本 */
function streamResponse(model) {
  const chunks = [new TextEncoder().encode(`data: ${JSON.stringify({ model, choices: [] })}\n\n`)]
  let i = 0
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
        cancel: async () => {},
      }),
    },
    text: async () => "",
  }
}

test("marvis_probe：mock fetch 首帧取 served model 并与声明比对", async () => {
  const dir = tmpDir("probe")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("deepseek-v4-1-flash-261017"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(out.slot, "main-auto")
  assert.equal(out.declared, "deepseek-v4-1-flash-261017")
  assert.equal(out.served, "deepseek-v4-1-flash-261017")
  assert.equal(out.ok, true)
  assert.equal(fetchImpl.calls.length, 1)
  assert.ok(fetchImpl.calls[0].url.endsWith("/v1/chat/completions"), "端点与 probe-served-model.mjs 一致")
})

test("marvis_probe：被路由到旧快照时 ok=false 且给出说明", async () => {
  const dir = tmpDir("probe2")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("deepseek-v4-flash-202605"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(out.ok, false)
  assert.equal(out.served, "deepseek-v4-flash-202605")
  assert.ok(String(out.note ?? "").includes("deepseek-v4-pro-external"))
})

test("marvis_probe：acknowledge 非 true → 400，且不发请求", async () => {
  const dir = tmpDir("probe3")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("x"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  await assert.rejects(
    () => plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: false }, { directory: dir }),
    (err) => err.status === 400 && /acknowledge/.test(err.message),
  )
  assert.equal(fetchImpl.calls.length, 0, "未确认不得发请求")
})

test("marvis_probe：WS-only 槽不发直连请求，返回 relay 探针说明", async () => {
  const dir = tmpDir("probe4")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("x"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  for (const m of ["gpt-5.4", "claude-sonnet-4-6", "claude-opus-4-6"]) {
    const out = await plugin.tool.marvis_probe.execute({ model: m, acknowledge: true }, { directory: dir })
    assert.equal(out.wsOnly, true, `${m} 是 WS-only`)
    assert.equal(out.served, null)
    assert.ok(String(out.note ?? "").includes("relay"))
  }
  assert.equal(fetchImpl.calls.length, 0, "WS-only 槽不得白耗一次必败直连")
})

test("marvis_probe：ctx.abort 预取消 → 入口拒绝（零签名零请求），signal 仍会合并进 fetch", async () => {
  const dir = tmpDir("probe5")
  writeProbeAuth(dir)
  let seenSignal = null
  let calls = 0
  const fetchImpl = mockFetch(async (url, init) => {
    calls += 1
    seenSignal = init?.signal
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
  })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const ctrl = new AbortController()
  ctrl.abort()
  // 0.1.3（B4）：入口预检——预取消直接拒绝，不签名不出网
  await assert.rejects(
    plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir, abort: ctrl.signal }),
    (e) => e.code === "cancelled" && e.status === 400,
  )
  assert.equal(calls, 0, "预取消零请求")
  // 未预取消的正常取消路径：signal 仍合并透传（合并层回归）
  const live = new AbortController()
  await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir, abort: live.signal })
    .catch(() => {})
  assert.ok(seenSignal, "fetch 收到 signal")
  assert.equal(seenSignal.aborted, false, "未取消时 signal 合并后未触发")
})

test("marvis_quota：ctx.abort 预取消 → 入口拒绝零请求（0.1.3 入口预检）", async () => {
  const dir = tmpDir("quota-abort")
  writeAuth(dir, { "marvis#q": { accountId: "Q", access: "TOKEN-q", metadata: { openid: "openidQ" } } })
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return { ok: true, status: 200, text: async () => "{}" }
  }
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const ctrl = new AbortController()
    ctrl.abort()
    await assert.rejects(
      plugin.tool.marvis_quota.execute({}, { directory: dir, abort: ctrl.signal }),
      (e) => e.code === "cancelled" && e.status === 400,
    )
    assert.equal(calls, 0, "已取消的信号：不再白耗上游请求")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("maskId：短串原样、长串首4尾4", () => {
  assert.equal(maskId("abc"), "abc")
  assert.equal(maskId("openidABCDEFGH"), "open…EFGH")
  assert.equal(maskId("0123456789abcdef"), "0123…cdef")
})

// ───────────────────────── ⑤ 0.1.1 回归（审计修复项）────────────────────────
test("accounts：{type:api,key} 形状可读且 key 优先于残留 access（M2）", async () => {
  const dir = tmpDir("auth-keyshape")
  writeAuth(dir, {
    "marvis#new": { type: "api", key: "TOKEN-new", refresh: "r1", accountId: "New", metadata: { openid: "openidNEW0123456789", guid: "g1", loginType: "2" } },
    "marvis#both": { type: "api", key: "TOKEN-current", access: "TOKEN-stale", accountId: "Both", metadata: { openid: "openidBOTH012345678", guid: "g2" } },
    "marvis#old": { access: "TOKEN-old", accountId: "Old", metadata: { openid: "openidOLD0123456789", guid: "g3" } },
  })
  const realFetch = globalThis.fetch
  const seenTokens = []
  globalThis.fetch = mockFetch(async (url, init) => {
    // businessHeaders 把令牌放进 Ual-Access-Access-Token；收集后断言三种形状都用了正确令牌
    seenTokens.push(String(init?.headers?.["Ual-Access-Access-Token"] ?? init?.headers?.["ual-access-access-token"] ?? ""))
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "10", used_tokens: "1", avail_tokens: "9" } }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.count, 3, "api 形状 / 新旧并存 / 老 access 三种账号都要读到")
    const dump = JSON.stringify(out)
    assert.ok(!dump.includes("TOKEN-"), "任何令牌都不进返回值")
    assert.deepEqual(new Set(seenTokens), new Set(["TOKEN-new", "TOKEN-current", "TOKEN-old"]), "请求头必须用各账号现行令牌（key 优先）")
  } finally {
    globalThis.fetch = realFetch
  }
  // 直接验读序：key 优先
  const { readMarvisAccounts } = await import("../src/accounts.mjs")
  const { list } = readMarvisAccounts(dir)
  const both = list.find((a) => a.displayName === "Both")
  assert.equal(both.acct.accessToken, "TOKEN-current", "新旧并存必须取 key（现行令牌），不取残留 access")
  assert.equal(both.credShape, "api")
  assert.equal(both.hasRefresh, false)
  const nw = list.find((a) => a.displayName === "New")
  assert.equal(nw.hasRefresh, true)
})

test("marvis_probe：未知槽 declared=null 时 ok=null（绝不把任意快照判成 ✓）（M1）", async () => {
  const dir = tmpDir("probe-unknown")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("some-random-snapshot"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "totally-unknown-slot", acknowledge: true }, { directory: dir })
  assert.equal(out.declared, null, "未知槽没有声明值")
  assert.equal(out.ok, null, "无从判定 → ok=null，不是 true")
  assert.equal(out.served, "some-random-snapshot")
  assert.ok(String(out.note ?? "").includes("没有声明值可比对"))
})

test("marvis_probe：非 200 响应体回显敏感串时脱敏（L2）", async () => {
  const dir = tmpDir("probe-sanitize")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => ({
    ok: false,
    status: 403,
    text: async () => `denied: Bearer abcdef0123456789abcdef0123456789 and openid SUPERSECRETOPENID1234567890`,
    body: null,
  }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(out.status, 403)
  assert.ok(!String(out.error ?? "").includes("abcdef0123456789abcdef0123456789"), "Bearer 令牌脱敏")
  assert.ok(!String(out.error ?? "").includes("SUPERSECRETOPENID1234567890"), "长 openid 脱敏")
})

test("marvis_risk_status：events[] 只给条数不透传 + consensus 段表达共因闸（效率点6/M3）", async () => {
  const dir = tmpDir("risk-events")
  const now = Date.now()
  writeRisk(dir, {
    breaker: {
      version: 2,
      accounts: {
        "*": { consecutiveOpens: 0, openedAt: now - 1000, failures: 9, reason: "cross-account", label: "跨账号共因", events: Array.from({ length: 50 }, (_, i) => ({ at: now - i, type: "open", cooldownMs: 900000 })) },
        acctA: { consecutiveOpens: 0, openedAt: 0, failures: 2, events: [{ at: now, type: "open", cooldownMs: 1 }] },
      },
    },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  const dump = JSON.stringify(out)
  assert.ok(!dump.includes('"events"'), "events 数组本体不得进返回值")
  const glob = out.breaker.buckets.find((b) => b.bucket === "*")
  assert.equal(glob.eventsCount, 50, "events 只给条数")
  assert.equal(out.breaker.consensus.n, 3, "默认 consensus=3（0.9.26）")
  assert.equal(out.breaker.consensus.enabled, true)
  assert.equal(out.breaker.consensus.tripped, true, "全局桶 open 且带 reason = 共因闸已 trip")
  assert.ok(out.breaker.consensus.globalRetryAfterMs > 0)
})

test("marvis_risk_status：openclaw.json 4 段优先级（marvis native 段压过 stableDir）（M7）", async () => {
  const dir = tmpDir("risk-openclaw")
  writeRisk(dir, { openclaw: { mode: "off", relayUrl: "ws://127.0.0.1:10123/" } })
  // marvis 根的 native/openclaw.json 优先级更高：造一个临时 marvis 根
  const fakeRoot = tmpDir("fake-marvis-root")
  mkdirSync(join(fakeRoot, "native"), { recursive: true })
  writeFileSync(join(fakeRoot, "native", "openclaw.json"), JSON.stringify({ mode: "relay", relayUrl: "ws://127.0.0.1:9999/" }), "utf8")
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, marvisDir: fakeRoot })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  assert.equal(out.transport.mode, "relay", "marvis native 段（relay）压过 stableDir 段（off）")
  assert.equal(out.transport.relayUrl, "ws://127.0.0.1:9999/")
  assert.ok(String(out.transport.configFile).includes("native"), "configFile 指明实际命中段")
})

test("marvis_risk_status：timing 滚动档补读（刚滚动过 sampled 不再偏少）", async () => {
  const dir = tmpDir("risk-rotate")
  const now = Date.now()
  const line = (i) => JSON.stringify({ t: new Date(now - i * 1000).toISOString(), model: "main-auto", status: 200, total_ms: i, ttfb_ms: i, err_type: "" })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "timing.jsonl"), [line(1), line(2)].join("\n") + "\n", "utf8")
  writeFileSync(join(dir, "timing.jsonl.1"), Array.from({ length: 40 }, (_, k) => line(k + 3)).join("\n") + "\n", "utf8")
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({ limit: 30 }, {})
  assert.equal(out.timing.sampled, 30, "主档 2 条 + 滚动档补 28 条")
})

test("marvis_risk_status：ctx.abort 已取消 → 400 + code:cancelled", async () => {
  const plugin = await entry.MarvisToolsPlugin({}, {})
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(
    () => plugin.tool.marvis_risk_status.execute({}, { abort: ctrl.signal }),
    (err) => err.status === 400 && err.code === "cancelled",
  )
})

test("marvis_quota：错误分类 code（http_401 / net_* / aborted / timeout）", async () => {
  const dir = tmpDir("quota-codes")
  writeAuth(dir, {
    "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } },
    "marvis#b": { accountId: "B", access: "TOKEN-b", metadata: { openid: "openidB" } },
    "marvis#c": { accountId: "C", access: "TOKEN-c", metadata: { openid: "openidC" } },
    "marvis#d": { accountId: "D", access: "TOKEN-d", metadata: { openid: "openidD" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    if (n === 1) return { ok: false, status: 401, text: async () => "{}" }
    if (n === 2) throw Object.assign(new Error("read ECONNRESET"), { name: "Error" })
    if (n === 3) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
    throw Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:443"), { name: "Error" })
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const byName = Object.fromEntries(out.accounts.map((a) => [a.displayName, a]))
    assert.equal(byName.A.code, "http_401")
    assert.equal(byName.B.code, "net_econnreset")
    assert.equal(byName.C.code, "aborted")
    assert.equal(byName.D.code, "net_etimedout", "网络码 ETIMEDOUT 不得误判成本地 timeout")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("marvis_quota：宿主 abort 中途触发 → 部分结果 + timedOut/pending（M4）", async () => {
  const dir = tmpDir("quota-budget")
  writeAuth(dir, {
    "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } },
    "marvis#b": { accountId: "B", access: "TOKEN-b", metadata: { openid: "openidB" } },
  })
  const realFetch = globalThis.fetch
  const ctrl = new AbortController()
  let seenSignal = null
  globalThis.fetch = mockFetch(async (url, init) => {
    seenSignal = init?.signal
    // 第一个账号成功后宿主取消
    ctrl.abort()
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "5", used_tokens: "0", avail_tokens: "5" } }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir, abort: ctrl.signal })
    assert.ok(seenSignal, "在飞请求的 fetch 收到合并 signal（abort 透传）")
    assert.equal(seenSignal.aborted, true)
    assert.equal(out.count, 1, "已采集的部分照常返回")
    assert.equal(out.timedOut, true)
    assert.deepEqual(out.pending, ["B"], "未采集账号进 pending，不误判成账号坏了")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("marvisModule：缺导出 → 501 + requiredExports 清单（M5）", async () => {
  const { marvisModule } = await import("../src/marvis-src.mjs")
  await assert.rejects(
    () => marvisModule("src/context.mjs", { marvisDir: MARVIS_ROOT }, ["BASE", "definitelyNotAnExport"]),
    (err) => err.status === 501 && Array.isArray(err.requiredExports) && err.requiredExports.includes("definitelyNotAnExport"),
  )
})

// ───────────────────────── ⑥ 0.1.2 审计修复回归 ─────────────────────────
test("marvis_quota：每账号超时按剩余预算钳制，不击穿 45s（B1）", async (t) => {
  const dir = tmpDir("quota-clamp")
  writeAuth(dir, {
    "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } },
    "marvis#b": { accountId: "B", access: "TOKEN-b", metadata: { openid: "openidB" } },
  })
  const realNow = Date.now
  const realTimeout = AbortSignal.timeout
  const base = realNow()
  let offset = 0
  const timeouts = []
  Date.now = () => base + offset
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return realTimeout(ms) }
  t.after(() => { Date.now = realNow; AbortSignal.timeout = realTimeout })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => {
    offset += 44_900 // 第一个账号完成时总预算只剩 100ms
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "5", used_tokens: "0", avail_tokens: "5" } }) }
  })
  t.after(() => { globalThis.fetch = realFetch })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
  await plugin.tool.marvis_quota.execute({}, { directory: dir })
  assert.equal(timeouts[0], 15_000, "首账号拿满 15s")
  assert.equal(timeouts[1], 100, "第二账号只拿剩余 100ms，不再拿满 15s")
})

test("marvis_quota：预算钳制导致的超时进 pending，不误报账号 timeout（B1b）", async (t) => {
  const dir = tmpDir("quota-clamp-timeout")
  writeAuth(dir, {
    "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } },
    "marvis#b": { accountId: "B", access: "TOKEN-b", metadata: { openid: "openidB" } },
  })
  const realNow = Date.now
  const base = realNow()
  let offset = 0
  Date.now = () => base + offset
  t.after(() => { Date.now = realNow })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    if (n === 1) {
      offset += 44_900 // 只剩 100ms 给第二个账号
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "5", used_tokens: "0", avail_tokens: "5" } }) }
    }
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  })
  t.after(() => { globalThis.fetch = realFetch })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
  const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
  assert.equal(out.count, 1, "只返回真正测到的账号")
  assert.equal(out.timedOut, true)
  assert.deepEqual(out.pending, ["B"], "预算不足的账号进 pending")
  assert.equal(out.accounts.some((a) => a.displayName === "B"), false, "不得把 B 记成账号 timeout")
})

test("marvis_risk_status：half-open 全局桶不再误报 consensus.tripped（B4b）", async () => {
  const dir = tmpDir("risk-consensus-half")
  const now = Date.now()
  writeRisk(dir, {
    breaker: {
      version: 2,
      accounts: {
        "*": {
          consecutiveOpens: 0,
          openedAt: now - 31 * 60_000,
          failures: 1,
          reason: "cross-account",
          events: [{ at: now - 31 * 60_000, type: "cross-account", cooldownMs: 871005 }],
        },
      },
    },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  const glob = out.breaker.buckets.find((b) => b.bucket === "*")
  assert.equal(glob.state, "half-open")
  assert.equal(glob.retryAfterMs, 0)
  assert.equal(out.breaker.consensus.tripped, false, "冷却已到期、breaker 正在放行，不能报 tripped")
  assert.equal(out.breaker.consensus.globalRetryAfterMs, 0)
})

test("marvis_risk_status：retryAfterMs 用落盘事件 cooldownMs，不吃 ±10% jitter（B4c）", async () => {
  const dir = tmpDir("risk-jitter")
  const now = Date.now()
  writeRisk(dir, {
    breaker: {
      version: 2,
      accounts: {
        a: {
          consecutiveOpens: 2,
          openedAt: now - 31 * 60_000,
          failures: 5,
          events: [{ at: now - 31 * 60_000, type: "open", cooldownMs: 3909293 }],
        },
      },
    },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  const b = out.breaker.buckets[0]
  assert.equal(b.state, "open")
  assert.equal(b.cooldownMs, 3909293, "实际冷却取自开闸事件，不是公式基数")
  assert.ok(Math.abs(b.retryAfterMs - (3909293 - 31 * 60_000)) < 2_000, `retryAfterMs 应约 2005354，实际 ${b.retryAfterMs}`)
})

test("marvis_risk_status：带空白的 mode 与 openclaw.mjs 一样归一到 auto（B3b）", async () => {
  const dir = tmpDir("risk-mode-space")
  writeRisk(dir, { openclaw: { mode: " relay " } })
  const saved = process.env.MARVIS_WS_MODE
  delete process.env.MARVIS_WS_MODE
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.transport.mode, "auto", "openclaw.mjs 不 trim，空白 mode 归一为 auto")
    assert.equal(out.transport.fileMode, " relay ")
  } finally {
    if (saved === undefined) delete process.env.MARVIS_WS_MODE
    else process.env.MARVIS_WS_MODE = saved
  }
})

test("marvis_quota：本地超时分类为 timeout，不与宿主取消混淆", async () => {
  const dir = tmpDir("quota-timeout-code")
  writeAuth(dir, { "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } } })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.accounts[0].code, "timeout")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("marvis_probe：model 值跨 chunk 分裂仍取到完整 served（B2）", async () => {
  const dir = tmpDir("probe-split")
  writeProbeAuth(dir)
  const full = "some-random-snapshot"
  const cut = 8
  const text = `data: ${JSON.stringify({ model: full, choices: [] })}\n\n`
  const idx = text.indexOf(full) + cut
  const chunks = [new TextEncoder().encode(text.slice(0, idx)), new TextEncoder().encode(text.slice(idx))]
  let i = 0
  const fetchImpl = mockFetch(async () => ({
    ok: true, status: 200,
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) },
    text: async () => "",
  }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "totally-unknown-slot", acknowledge: true }, { directory: dir })
  assert.equal(out.served, full, "跨 chunk 分裂不得 served=null")
  assert.equal(out.ok, null)
})

test("marvis_probe：指定账号无匹配 → 400，绝不静默用第一个账号发请求（B5）", async () => {
  const dir = tmpDir("probe-no-match")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("x"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  await assert.rejects(
    () => plugin.tool.marvis_probe.execute({ model: "main-auto", account: "完全不存在的账号", acknowledge: true }, { directory: dir }),
    (err) => err.status === 400,
  )
  assert.equal(fetchImpl.calls.length, 0, "无匹配账号不得发真实请求")
})

test("marvis_risk_status：account 作用域无 reason 全局残留自愈为 closed（B4）", async () => {
  const dir = tmpDir("risk-stale")
  const saved = process.env.MARVIS_RISK_SCOPE
  delete process.env.MARVIS_RISK_SCOPE
  try {
    writeRisk(dir, { breaker: { version: 2, accounts: { "*": { openedAt: Date.now() - 1000, failures: 9, consecutiveOpens: 0 } } } })
    const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    const glob = out.breaker.buckets.find((b) => b.bucket === "*")
    assert.equal(glob.state, "closed")
    assert.equal(glob.stale, true)
    assert.equal(glob.retryAfterMs, 0)
    assert.equal(out.breaker.anyOpen, false)
  } finally {
    if (saved === undefined) delete process.env.MARVIS_RISK_SCOPE
    else process.env.MARVIS_RISK_SCOPE = saved
  }
})

test("marvis_risk_status：relayUrl 全链优先级 + 第3段用 MARVIS_NATIVE_DIR（B3）", async () => {
  const dir = tmpDir("risk-relay-prio")
  const envDir = tmpDir("risk-native-env")
  const fakeRoot = tmpDir("risk-relay-root")
  writeRisk(dir, { openclaw: { mode: "relay", url: "ws://file-url/", relayUrl: "ws://relay-url/" } })
  writeRisk(envDir, { openclaw: { mode: "off" } })
  const saved = { ws: process.env.MARVIS_WS_URL, local: process.env.MARVIS_LOCAL_WS, native: process.env.MARVIS_NATIVE_DIR }
  try {
    process.env.MARVIS_WS_URL = "ws://env-url/"
    let plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, marvisDir: fakeRoot })
    let out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.transport.relayUrl, "ws://env-url/", "env MARVIS_WS_URL 最高")
    delete process.env.MARVIS_WS_URL
    plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, marvisDir: fakeRoot })
    out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.transport.relayUrl, "ws://file-url/", "其次 cfg.url")
    process.env.MARVIS_LOCAL_WS = "ws://local-ws/"
    writeRisk(dir, { openclaw: { mode: "relay", relayUrl: "ws://relay-url/" } })
    plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, marvisDir: fakeRoot })
    out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.transport.relayUrl, "ws://local-ws/", "再次 env MARVIS_LOCAL_WS")
    delete process.env.MARVIS_LOCAL_WS
    // 第 3 段：options.nativeDir 优先；无 options 时 env MARVIS_NATIVE_DIR 压过 stableDir（fakeRoot 无 native）
    process.env.MARVIS_NATIVE_DIR = envDir
    plugin = await entry.MarvisToolsPlugin({}, { nativeDir: envDir, marvisDir: fakeRoot })
    out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.transport.mode, "off", "第3段读 MARVIS_NATIVE_DIR/openclaw.json")
    assert.ok(String(out.transport.configFile).includes(envDir))
  } finally {
    for (const [k, v] of [["MARVIS_WS_URL", saved.ws], ["MARVIS_LOCAL_WS", saved.local], ["MARVIS_NATIVE_DIR", saved.native]]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("marvis_risk_status：timing 多块尾倒读不切断中文 UTF-8（B6）", async () => {
  const dir = tmpDir("risk-utf8-tail")
  const now = Date.now()
  const lines = Array.from({ length: 2000 }, (_, k) => JSON.stringify({
    t: new Date(now - (2000 - k) * 1000).toISOString(),
    model: "main-auto", status: 500, total_ms: k, ttfb_ms: k, err_type: "中文错误",
  }))
  writeRisk(dir, { timingLines: lines })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({ limit: 200 }, {})
  assert.equal(out.timing.sampled, 200)
  assert.equal(out.timing.byType["中文错误"], 200, "跨 64KB 块的多字节字符不得变 U+FFFD")
  assert.ok(!JSON.stringify(out).includes("\uFFFD"), "返回值无乱码替换符")
})

// ───────────────────────── ⑥ 0.1.3 回归（第四轮审计修复项）────────────────────────
test("marvis_quota：上游缺字段一律 null，绝不伪造 0；全缺 → no_data（C1）", async () => {
  const dir = tmpDir("quota-missing-fields")
  writeAuth(dir, {
    "marvis#partial": { accountId: "Partial", access: "TOKEN-p", metadata: { openid: "openidP" } },
    "marvis#empty": { accountId: "Empty", access: "TOKEN-e", metadata: { openid: "openidE" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    // 第一个账号只回 total/used（缺 avail/frozen）；第二个 data 里没有任何钱包字段
    const data = n === 1 ? { total_tokens: "100", used_tokens: "40" } : {}
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const partial = out.accounts.find((a) => a.displayName === "Partial")
    const empty = out.accounts.find((a) => a.displayName === "Empty")
    assert.equal(partial.total, 100)
    assert.equal(partial.avail, 60, "avail 缺失但 total/used 都在 → 推算 100-40")
    assert.equal(partial.frozen, null, "frozen 缺失 → null，不是 0")
    assert.equal(empty.code, "no_data", "没有任何钱包字段 → no_data")
    assert.equal(empty.total, null)
    assert.equal(empty.avail, null)
    assert.ok(!JSON.stringify(out).includes('"total":0'), "不得把缺失报成 total:0")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("marvis_probe：默认走 directPost 强制直连，不吃宿主代理的全局 fetch（C2）", async () => {
  const dir = tmpDir("probe-default-transport")
  writeProbeAuth(dir)
  // 造一个最小 marvis 桩目录：directnet.directPost 记录调用，context/protocol 给探针所需导出
  const stub = tmpDir("probe-stub-marvis")
  mkdirSync(join(stub, "src", "marvis"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"),
    `export const BASE_V1="https://stub.example/v1";
     export const DISPLAY_BY_SLOT={"main-auto":"deepseek-v4-1-flash-261017"};
     export const expectedServedModel=()=>"deepseek-v4-1-flash-261017";
     export const canonicalModelId=(m)=>m;
     export const isWsOnlySlot=()=>false;`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "protocol.mjs"),
    `export const llmHeaders=async()=>({});`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `export const directPost=(url,opts)=>{ globalThis.__directPostCalls=(globalThis.__directPostCalls??0)+1;
       const chunks=[new TextEncoder().encode('data: {"model":"deepseek-v4-1-flash-261017"}\\n\\n')];let i=0;
       return Promise.resolve({ok:true,status:200,
         body:{getReader:()=>({read:async()=>(i<chunks.length?{done:false,value:chunks[i++]}:{done:true}),cancel:async()=>{}})},
         text:async()=>""});};`, "utf8")
  const realFetch = globalThis.fetch
  let globalCalls = 0
  globalThis.__directPostCalls = 0
  globalThis.fetch = async () => { globalCalls += 1; throw new Error("全局 fetch 不应被探针使用") }
  try {
    // 不注入 options.fetch → 必须落到 directPost
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub })
    const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
    assert.equal(globalThis.__directPostCalls, 1, "默认传输必须是 directPost（强制直连）")
    assert.equal(globalCalls, 0, "不得走吃代理的全局 fetch")
    assert.equal(out.served, "deepseek-v4-1-flash-261017")
    assert.equal(out.ok, true)
  } finally {
    globalThis.fetch = realFetch
    delete globalThis.__directPostCalls
  }
})

// ───────────────────────── ⑦ 0.1.3 第四轮审计修复回归 ─────────────────────────

/** JSON 体 mock（content-type 可选）：probe 的 A3 回归用 */
function jsonResponse(obj, contentType) {
  const chunks = [new TextEncoder().encode(JSON.stringify(obj))]
  let i = 0
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? (contentType ?? "application/json") : null) },
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
        cancel: async () => {},
      }),
    },
    text: async () => JSON.stringify(obj),
  }
}

/** 最小 marvis 桩目录（probe 各回归共用）：context/protocol/directnet 齐备 */
function stubMarvisDir(tag, { directPostImpl } = {}) {
  const stub = tmpDir(`stub-${tag}`)
  mkdirSync(join(stub, "src", "marvis"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"),
    `export const BASE_V1="https://stub.example/v1";
     export const DISPLAY_BY_SLOT={"main-auto":"deepseek-v4-1-flash-261017"};
     export const expectedServedModel=()=>"deepseek-v4-1-flash-261017";
     export const canonicalModelId=(m)=>m;
     export const isWsOnlySlot=()=>false;`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "protocol.mjs"),
    `globalThis.__llmHeaderCalls=(globalThis.__llmHeaderCalls??0)+1;
     export const llmHeaders=async()=>({});`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `globalThis.__directPostCalls=(globalThis.__directPostCalls??0)+1;
     export const directPost=${directPostImpl ?? "async()=>{throw new Error('directPost 不应被调用')}"};`, "utf8")
  return stub
}

test("marvis_probe：200+JSON 业务信封按业务码归一，不再把信封里的 model 误读成快照（A3）", async () => {
  const dir = tmpDir("probe-biz-envelope")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("biz")
  const plugin = await entry.MarvisToolsPlugin({}, {
    marvisDir: stub,
    fetch: async () => jsonResponse({ code: 4100404, message: "risk control", model: "main-auto" }),
  })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(out.served, null, "业务信封里的 model 字段不得当 served")
  assert.equal(out.code, "http_200_biz_4100404", "200 业务码要有 code 分类")
  assert.equal(out.ok, false)
  assert.ok(!JSON.stringify(out).includes("被路由到了别的快照"), "风控不得误诊成快照降级")
  assert.ok(String(out.error).includes("risk") || String(out.error).includes("4100404"))
})

test("marvis_probe：200 JSON 完成体里的 model 合法提取；无 model 给 empty_success_envelope（A3）", async () => {
  const dir = tmpDir("probe-json-ok")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("jsonok")
  const plugin1 = await entry.MarvisToolsPlugin({}, {
    marvisDir: stub,
    fetch: async () => jsonResponse({ model: "deepseek-v4-1-flash-261017", choices: [{ message: { content: "hi" } }] }),
  })
  const okOut = await plugin1.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(okOut.served, "deepseek-v4-1-flash-261017")
  assert.equal(okOut.ok, true)

  const plugin2 = await entry.MarvisToolsPlugin({}, {
    marvisDir: stub,
    fetch: async () => jsonResponse({ code: 0, choices: [] }),
  })
  const emptyOut = await plugin2.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(emptyOut.served, null)
  assert.equal(emptyOut.code, "empty_success_envelope")
  assert.equal(emptyOut.ok, false)
})

test("marvis_probe：熔断冷却中默认拒发，force:true 才放行（B1）", async () => {
  const dir = tmpDir("probe-cooldown")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("cooldown")
  const breakerDir = tmpDir("probe-breaker")
  const now = Date.now()
  writeRisk(breakerDir, {
    breaker: {
      version: 2,
      accounts: {
        "*": { consecutiveOpens: 1, openedAt: now - 60_000, failures: 9, reason: "cross-account", label: "全局" },
      },
    },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, nativeDir: breakerDir })
  globalThis.__directPostCalls = 0
  try {
    const blocked = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
    assert.equal(blocked.blocked, "cooldown", "冷却中要拒发")
    assert.equal(blocked.code, "breaker_cooldown")
    assert.equal(blocked.ok, null)
    assert.ok(blocked.retryAfterMs > 0)
    assert.equal(globalThis.__directPostCalls ?? 0, 0, "拒发时零真实请求")

    const forced = await entry.MarvisToolsPlugin({}, {
      marvisDir: stub,
      nativeDir: breakerDir,
      fetch: async () => jsonResponse({ model: "deepseek-v4-1-flash-261017", choices: [] }),
    })
    const out = await forced.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true, force: true }, { directory: dir })
    assert.equal(out.served, "deepseek-v4-1-flash-261017", "force:true 放行")
    assert.equal(out.blocked, undefined)
  } finally {
    delete globalThis.__directPostCalls
  }
})

test("marvis_probe：入口已取消零签名零请求（B4）；错误带分类码（B3）", async () => {
  const dir = tmpDir("probe-precancel")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("precancel")
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub })
  const ctl = new AbortController()
  ctl.abort()
  globalThis.__llmHeaderCalls = 0
  try {
    await assert.rejects(
      plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir, abort: ctl.signal }),
      (e) => e.code === "cancelled",
    )
    assert.equal(globalThis.__llmHeaderCalls ?? 0, 0, "取消后不得做 uskey 签名")

    const failing = await entry.MarvisToolsPlugin({}, {
      marvisDir: stub,
      fetch: async () => { throw new Error("connect ECONNRESET") },
    })
    const out = await failing.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
    assert.equal(out.code, "net_econnreset", "网络错误要有 net_* 分类码")
  } finally {
    delete globalThis.__llmHeaderCalls
  }
})

test("marvis_quota：宿主取消进 cancelled 且 timedOut 仍为真（B9 向后兼容）", async () => {
  const dir = tmpDir("quota-cancelled")
  writeAuth(dir, {
    "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA1" } },
    "marvis#b": { accountId: "B", access: "TOKEN-b", metadata: { openid: "openidB1" } },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
  const ctl = new AbortController()
  // 完全预取消：入口直接拒绝（与 risk/probe 同口径）
  ctl.abort()
  await assert.rejects(
    plugin.tool.marvis_quota.execute({}, { directory: dir, abort: ctl.signal }),
    (e) => e.code === "cancelled",
  )
  // 中途取消：第一个账号请求在飞时取消 → cancelled 标志 + pending，timedOut 兼容真
  const ctl2 = new AbortController()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve({ ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "1", used_tokens: "0" } }) }), 5000)
    init.signal?.addEventListener("abort", () => {
      clearTimeout(t)
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))
    }, { once: true })
  })
  try {
    const pending = plugin.tool.marvis_quota.execute({}, { directory: dir, abort: ctl2.signal })
    setTimeout(() => ctl2.abort(), 80)
    const out = await pending
    assert.equal(out.timedOut, true)
    assert.equal(out.cancelled, true, "取消要有独立 cancelled 标志")
    assert.equal(out.budgetExhausted, undefined, "取消不是预算耗尽")
    assert.deepEqual(out.pending.sort(), ["A", "B"])
  } finally {
    globalThis.fetch = realFetch
  }
})

test("mergeSignal：无 AbortSignal.any 时兜底不丢 deadline 也不丢宿主取消（B5）", async () => {
  const { mergeSignal } = await import("../src/signal.mjs")
  const savedAny = AbortSignal.any
  delete AbortSignal.any
  try {
    const ctl = new AbortController()
    const s1 = mergeSignal(ctl.signal, 60_000)
    ctl.abort()
    assert.equal(s1.aborted, true, "宿主取消要透传")

    const s2 = mergeSignal(undefined, 40)
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(s2.aborted, true, "deadline 在无 any() 兜底下仍要触发")
  } finally {
    AbortSignal.any = savedAny
  }
})

test("marvis_risk_status：limit:null 回默认 50 不被钳成 1（A4）", async () => {
  const dir = tmpDir("risk-limit-null")
  const lines = Array.from({ length: 60 }, (_, k) =>
    JSON.stringify({ t: `2026-12-11T0${k % 10}:00:00Z`, model: "main-auto", status: 200, total_ms: k, ttfb_ms: k }))
  writeRisk(dir, { timingLines: lines })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, relayProbe: false })
  const out = await plugin.tool.marvis_risk_status.execute({ limit: null }, {})
  assert.equal(out.timing.sampled, 50, "null → 默认 50")
  const out2 = await plugin.tool.marvis_risk_status.execute({ limit: 5 }, {})
  assert.equal(out2.timing.sampled, 5)
})

test("marvis_risk_status：transport 带 relayReachable 本机 TCP 探测（D2）+ 桶带 cooldownSource（B6）", async () => {
  const dir = tmpDir("risk-relay")
  const now = Date.now()
  writeRisk(dir, {
    breaker: {
      version: 2,
      accounts: { aaa: { consecutiveOpens: 0, openedAt: now - 60_000, failures: 5, label: "AA" } },
    },
  })
  process.env.MARVIS_WS_URL = "ws://127.0.0.1:1/" // 不可达端口，确定 false
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.transport.relayReachable, false, "关着的端口必须 false")
    assert.equal(typeof out.transport.relayProbeMs, "number")
    const bucket = out.breaker.buckets.find((b) => b.bucket === "aaa")
    assert.equal(bucket.state, "open")
    assert.ok(["event", "formula"].includes(bucket.cooldownSource), "冷却来源要标 event/formula")
  } finally {
    delete process.env.MARVIS_WS_URL
  }
})

test("marvis_login_status：形状诊断零网络，令牌绝不外泄（D1）", async () => {
  const dir = tmpDir("login-status")
  writeAuth(dir, {
    "marvis#good": { type: "oauth", key: "REAL-TOKEN-KEY", refresh: "REFRESH-XYZ", expires: Date.now() + 3600_000, accountId: "Good", metadata: { openid: "openidGOOD12345", guid: "g" } },
    "marvis#apiref": { type: "api", key: "API-TOKEN", refresh: "r2", expires: Date.now() + 7200_000, accountId: "ApiRef", metadata: { openid: "openidAPI123456", guid: "g" } },
    "marvis#broken": { type: "oauth", accountId: "Broken", metadata: {} },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
  const out = await plugin.tool.marvis_login_status.execute({}, { directory: dir })
  assert.equal(out.network, false)
  assert.equal(out.count, 3)
  assert.equal(out.usableCount, 2)
  const good = out.accounts.find((a) => a.displayName === "Good")
  assert.equal(good.credShape, "oauth")
  assert.equal(good.hasRefresh, true)
  assert.ok(good.expiresInSec > 0)
  assert.ok(good.hints.some((h) => h.includes("可续期形状正常")))
  const apiRef = out.accounts.find((a) => a.displayName === "ApiRef")
  assert.ok(apiRef.hints.some((h) => h.includes("不对 api 记录调度")), "api+refresh 要给 BUG #142 提示")
  const broken = out.accounts.find((a) => a.displayName === "Broken")
  assert.equal(broken.usable, false)
  assert.ok(broken.hints.some((h) => h.includes("不可用")))
  const dumped = JSON.stringify(out)
  assert.ok(!dumped.includes("REAL-TOKEN-KEY") && !dumped.includes("API-TOKEN") && !dumped.includes("REFRESH-XYZ"), "令牌绝不进返回值")
})
test("R7-T1 marvis_quota：显式 null/空串/布尔 一律 null，不 Number() 成 0（第七轮）", async () => {
  const dir = tmpDir("quota-null-strings")
  writeAuth(dir, {
    "marvis#n1": { accountId: "N1", access: "TOKEN-1", metadata: { openid: "openid1" } },
    "marvis#n2": { accountId: "N2", access: "TOKEN-2", metadata: { openid: "openid2" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    // 显式 null / 空串 / 布尔 false —— Number() 全会变 0，必须被守成 null
    const data = n === 1
      ? { total_tokens: null, used_tokens: "", frozen_tokens: false, avail_tokens: " " }
      : { total_tokens: "  ", used_tokens: null, avail_tokens: false }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const n1 = out.accounts.find((a) => a.displayName === "N1")
    const n2 = out.accounts.find((a) => a.displayName === "N2")
    assert.equal(n1.code, "no_data", "全 null/空串/布尔 → 没数据，不是 {avail:0,...}")
    assert.equal(n1.avail, null)
    assert.equal(n1.total, null)
    assert.equal(n1.frozen, null)
    assert.equal(n2.code, "no_data")
    assert.equal(n2.avail, null)
    assert.ok(!JSON.stringify(out).includes('"avail":0'), "绝不把 null/空串/布尔报成 0")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("R8-B1 marvis_quota：数组/进制串/指数串不伪造数值（第八轮）", async () => {
  const dir = tmpDir("quota-array-hex")
  writeAuth(dir, {
    "marvis#a1": { accountId: "A1", access: "TOKEN-1", metadata: { openid: "openid1" } },
    "marvis#a2": { accountId: "A2", access: "TOKEN-2", metadata: { openid: "openid2" } },
    "marvis#a3": { accountId: "A3", access: "TOKEN-3", metadata: { openid: "openid3" } },
    "marvis#a4": { accountId: "A4", access: "TOKEN-4", metadata: { openid: "openid4" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    const data = n === 1
      ? { total_tokens: [], used_tokens: [], avail_tokens: [] }
      : n === 2
        ? { total_tokens: [10000000], used_tokens: [5] }
        : n === 3
          ? { total_tokens: "0x10", used_tokens: "1e3" }
          : { total_tokens: "10000000", used_tokens: "0", avail_tokens: "10000000" }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    for (const name of ["A1", "A2", "A3"]) {
      const a = out.accounts.find((x) => x.displayName === name)
      assert.equal(a.code, "no_data", name + " 数组/进制/指数 → 没数据")
      assert.equal(a.avail, null)
      assert.equal(a.total, null)
    }
    const a4 = out.accounts.find((x) => x.displayName === "A4")
    assert.equal(a4.total, 10000000, "合法十进制数字串仍原样接受")
    assert.equal(a4.avail, 10000000)
    assert.ok(!JSON.stringify(out).includes('"avail":0'), "绝不把数组/进制串报成 0")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("R8-B6 sanitizeProbeError：先打码后截断 + 短 mv_/1_ 不设长度门槛（第八轮）", async () => {
  const { sanitizeProbeError } = await import("../src/errors.mjs")
  const cross = "p".repeat(153) + "=" + "mv_" + "a".repeat(30)
  const s1 = sanitizeProbeError(cross)
  assert.ok(!s1.includes("mv_aaa"), "跨 160 边界的 mv_ 残段不得泄露")
  assert.ok(s1.includes("[已脱敏]"), "须打码")
  const shortMv = "mv_" + "b".repeat(12)
  assert.ok(!sanitizeProbeError("token=" + shortMv + " rejected").includes(shortMv), "短 mv_ 整体打码")
  const short1 = "1_" + "d".repeat(16)
  assert.ok(!sanitizeProbeError("refresh=" + short1).includes(short1), "短 1_ 整体打码")
  const jwt = ["eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9", "E".repeat(24), "F".repeat(24)].join(".")
  assert.ok(!sanitizeProbeError(jwt).includes("eyJ0eXAi"), "typ 首 JWT 整条打码")
  const bearer = "Bearer " + "mv_" + "Z".repeat(40)
  assert.ok(!sanitizeProbeError(bearer).includes("Z".repeat(40)), "Bearer 长令牌仍覆盖")
})
