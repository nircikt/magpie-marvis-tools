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
test("入口只导出一个函数，且返回 {tool:{marvis_quota,marvis_risk_status,marvis_probe}}", async () => {
  const fns = Object.values(entry).filter((v) => typeof v === "function")
  assert.equal(fns.length, 1, "入口必须只导出一个工厂（多导出会被当第二个插件）")
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
  assert.ok(plugin && plugin.tool && typeof plugin.tool === "object", "返回 {tool:{...}}")
  const names = Object.keys(plugin.tool).sort()
  assert.deepEqual(names, ["marvis_probe", "marvis_quota", "marvis_risk_status"])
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

  assert.deepEqual(out.pacing, { minMs: 800, jitterMs: 400, idleMs: 1600, scope: "global" })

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

test("marvis_probe：ctx.abort 透传 —— 已取消的 signal 会传给 fetch", async () => {
  const dir = tmpDir("probe5")
  writeProbeAuth(dir)
  let seenSignal = null
  const fetchImpl = mockFetch(async (url, init) => {
    seenSignal = init?.signal
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
  })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  const ctrl = new AbortController()
  ctrl.abort()
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir, abort: ctrl.signal })
  assert.ok(seenSignal, "fetch 收到 signal")
  assert.equal(seenSignal.aborted, true, "宿主 AbortSignal 已透传并合并")
  assert.equal(out.status, 0)
  assert.match(String(out.error ?? ""), /abort/i)
})

test("marvis_quota：ctx.abort 已取消 → 零请求 + timedOut/pending（0.1.1 预算语义）", async () => {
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
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir, abort: ctrl.signal })
    assert.equal(calls, 0, "已取消的信号：不再白耗上游请求")
    assert.equal(out.timedOut, true)
    assert.deepEqual(out.pending, ["Q"])
  } finally {
    globalThis.fetch = realFetch
  }
})

test("maskId：短串原样、长串首4尾4", () => {
  assert.equal(maskId("abc"), "abc")
  assert.equal(maskId("openidABCDEFGH"), "open…EFGH")
  assert.equal(maskId("0123456789abcdef"), "0123…cdef")
})

// ───────────────────────── ⑤ 0.1.1 回归（审计修复项）────────────────────���────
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
    // businessHeaders 会把令牌放进签名头；这里只验证请求数与返回形状
    seenTokens.push(String(init?.headers?.["Ual-Access-Token"] ?? init?.headers?.["ual-access-token"] ?? ""))
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "10", used_tokens: "1", avail_tokens: "9" } }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.count, 3, "api 形状 / 新旧并存 / 老 access 三种账号都要读到")
    const dump = JSON.stringify(out)
    assert.ok(!dump.includes("TOKEN-"), "任何令牌都不进返回值")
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
        "*": { consecutiveOpens: 0, openedAt: now - 1000, failures: 9, reason: "cross-account", label: "跨账号共因", events: Array.from({ length: 50 }, (_, i) => ({ at: now - i, type: "open", cooldownMs: 1000 })) },
        acctA: { consecutiveOpens: 0, openedAt: 0, failures: 2, events: [{ at: now, type: "open", cooldownMs: 1 }] },
      },
    },
  })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  const dump = JSON.stringify(out)
  assert.ok(!dump.includes('"cooldownMs"'), "events 数组本体不得进返回值")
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

test("marvis_quota：错误分类 code（http_401 / net_* / aborted）", async () => {
  const dir = tmpDir("quota-codes")
  writeAuth(dir, {
    "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } },
    "marvis#b": { accountId: "B", access: "TOKEN-b", metadata: { openid: "openidB" } },
    "marvis#c": { accountId: "C", access: "TOKEN-c", metadata: { openid: "openidC" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    if (n === 1) return { ok: false, status: 401, text: async () => "{}" }
    if (n === 2) throw Object.assign(new Error("read ECONNRESET"), { name: "Error" })
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" })
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const byName = Object.fromEntries(out.accounts.map((a) => [a.displayName, a]))
    assert.equal(byName.A.code, "http_401")
    assert.equal(byName.B.code, "net_econnreset")
    assert.equal(byName.C.code, "aborted")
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