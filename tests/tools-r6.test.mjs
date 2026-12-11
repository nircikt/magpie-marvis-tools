// tests/tools-r6.test.mjs —— 第六轮自检修复回归（T6-3 / T6-8b / D1-D4 / 疑似①④）
//
// 全离线：fetch 一律 mock，状态/凭据全部 mkdtemp 夹具；绝不发真实上游请求。
// 红→绿自证：本文件在修复前（HEAD 3a0f3fd）源码上跑，T6-3/T6-8b/D1-D4/疑似① 对应用例应红。
// 疑似④ 只读平级 magpie-marvis 做常量对照（import 已导出真值 + 源码文本提取未导出常量），
// 绝不改动 provider 仓的任何文件。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import * as entry from "../index.mjs"
import * as errorsNS from "../src/errors.mjs"
import { marvisModule } from "../src/marvis-src.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")
const MARVIS_ROOT = join(ROOT, "..", "magpie-marvis")
// 版本断言从 package.json 动态取——升版时只需改文档与轮次/计数，不用改版本字面量。
const PKG_VER = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version

/** 与 tools-behavior.test.mjs 同口径：随机 uskey 兜底 + 假 qimei，不碰 DLL、不出网 */
const EMPTY_NATIVE = mkdtempSync(join(tmpdir(), "tmp-marvis-r6-native-"))
process.env.MARVIS_NATIVE_DIR = EMPTY_NATIVE
process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_QIMEI36 = "a".repeat(36)
process.env.MARVIS_USKEY_URL = ""
delete process.env.MARVIS_WS_MODE

const t0 = []
process.on("exit", () => {
  for (const d of [...t0, EMPTY_NATIVE]) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* 已清理 */ }
  }
})
function tmpDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-r6-${tag}-`))
  t0.push(d)
  return d
}
function writeAuth(dir, entries) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
}
function mockFetch(handler) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init)
  }
  fn.calls = calls
  return fn
}
/** 最小 marvis 桩目录：context/protocol/directnet 齐备（probe 回归用） */
function stubMarvisDir(tag) {
  const stub = tmpDir(`stub-${tag}`)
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
    `export const directPost=async()=>{throw new Error('directPost 不应被调用')};`, "utf8")
  return stub
}
/** 临时清掉一批 env（undefined 保存/恢复），保证默认值对照不受宿主环境影响 */
async function withEnvCleared(names, fn) {
  const saved = {}
  for (const k of names) { saved[k] = process.env[k]; delete process.env[k] }
  try { return await fn() } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
const RISK_ENVS = [
  "MARVIS_RISK_COOLDOWN_MS", "MARVIS_RISK_CONSENSUS", "MARVIS_RISK_WINDOW_MS", "MARVIS_RISK_SCOPE",
  "MARVIS_MIN_REQUEST_INTERVAL_MS", "MARVIS_REQUEST_JITTER_MS", "MARVIS_PACING_IDLE_MS", "MARVIS_PACING_SCOPE",
]

// ───────────────────────── T6-3 timingStats 原型键 ─────────────────────────

test("T6-3：timing.jsonl err_type=__proto__/constructor 计数不丢失不污染（byType 无原型链）", async () => {
  const dir = tmpDir("t63-proto")
  const now = Date.now()
  const line = (i, errType) => JSON.stringify({
    t: new Date(now - (6 - i) * 1000).toISOString(),
    model: "main-auto", status: 500, total_ms: i, ttfb_ms: i, err_type: errType,
  })
  const lines = [
    line(1, "__proto__"), line(2, "__proto__"),
    line(3, "constructor"), line(4, "constructor"),
    line(5, "normal"),
  ]
  writeFileSync(join(dir, "timing.jsonl"), lines.join("\n") + "\n", "utf8")
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, relayProbe: false })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  assert.equal(out.timing.sampled, 5)
  assert.equal(out.timing.errors, 5, "5 条错误一条都不能丢")
  const bt = out.timing.byType
  assert.equal(Object.getPrototypeOf(bt), null, "byType 必须是 Object.create(null)（普通对象 __proto__ 赋值被 setter 吞）")
  assert.equal(Object.getPrototypeOf(out.timing.byStatus), null, "byStatus 同理")
  assert.ok(Object.hasOwn(bt, "__proto__"), "__proto__ 必须是 own 计数键")
  assert.equal(bt["__proto__"], 2, "__proto__ 计数 2（修前被 setter 吞成丢失）")
  assert.equal(bt.constructor, 2, "constructor 计数 2（修前初值是 Object 函数被字符串拼接）")
  assert.equal(bt.normal, 1)
  const sum = Object.values(bt).reduce((a, b) => a + b, 0)
  assert.equal(sum, 5, "byType 计数合计 = errors = 5（修前合计 1 + 函数拼接串）")
  assert.equal(out.timing.byStatus["500"], 5)
  // 返回值必须可 JSON 序列化且 round-trip 后 __proto__ 仍是 own 数据键
  const rt = JSON.parse(JSON.stringify(out.timing)).byType
  assert.ok(Object.hasOwn(rt, "__proto__"))
  assert.equal(rt["__proto__"], 2)
  assert.equal(rt.constructor, 2)
})

// ─────────────────────────── T6-8b quota description 口径 ─────────────────────────

test("T6-8b：marvis_quota description 是配置目录口径，不再误导「工作目录」", async () => {
  const plugin = await entry.MarvisToolsPlugin({}, {})
  const desc = plugin.tool.marvis_quota.description
  assert.ok(!desc.includes("工作目录"), `description 不得再写「工作目录」（第五轮 B1 后主口径是配置目录）：${desc}`)
  assert.ok(desc.includes("配置目录"), "要写明 magpie 配置目录")
  assert.ok(desc.includes("MAGPIE_CONFIG") && desc.includes("XDG_CONFIG_HOME"), "要写明解析序 MAGPIE_CONFIG>XDG_CONFIG_HOME>~/.config/magpie")
  assert.ok(desc.includes("ctx.directory"), "要写明 ctx.directory 含 plugin-auth.json 时优先")
})

// ───────────────────────── D1-D3 README 文案 ─────────────────────────

test("D1：README 当前版本行与 package.json 一致，轮次是第十二轮（不得写第七轮）", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const line = readme.split("\n").find((l) => l.includes("当前版本"))
  assert.ok(line, "README 要有「当前版本」行")
  assert.ok(line.includes(PKG_VER), `当前版本行须含 package.json 版本 ${PKG_VER}`)
  assert.ok(line.includes("第十二轮自检修复"), `当前版本对应第十二轮：${line}`)
  assert.ok(!line.includes("第七轮自检修复"), "不得写成第七轮（那是 0.1.6）")
})

test("D2：README 测试数归属正确——123/41 是当前版本第十二轮，0.1.3 第四轮是 47/37", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  assert.ok(!readme.includes("0.1.3 第五轮修复后实测"), "测试数不得归到 0.1.3 名下")
  assert.ok(readme.includes(`${PKG_VER} 第十二轮修复后实测：123`), `123 测试归属当前版本 ${PKG_VER} 第十二轮`)
  assert.ok(/0\.1\.3 第四轮 47/.test(readme), "0.1.3 第四轮 47/37 作历史对照")
})

test("D3：README 测试命令覆盖全部 tests/*.test.mjs（照抄能跑出全量）", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const globCmd = /--test --test-force-exit tests[\\/]\*\.test\.mjs/.test(readme)
  const bothFiles = readme.includes("tools-behavior.test.mjs") && /--test[^\n]*tools-r5\.test\.mjs/.test(readme)
  assert.ok(globCmd || bothFiles, "命令要用 tests\\*.test.mjs 通配或补齐第二行，只跑 tools-behavior 漏掉 r5/r6")
})

// ───────────────────────── D4 marvisModule 兼容版本文案 ─────────────────────────

test("D4：marvisModule 501 文案同步当前版本「实测兼容 0.9.36/0.9.37/0.9.38」（不再写 0.1.3/0.9.29）", async () => {
  const stub = tmpDir("d4-stub")
  mkdirSync(join(stub, "src"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"), `export const BASE="https://stub.example";`, "utf8")
  await assert.rejects(
    () => marvisModule("src/context.mjs", { marvisDir: stub }, ["__definitely_missing__"]),
    (err) => {
      assert.equal(err.status, 501)
      assert.ok(err.message.includes(`${PKG_VER} 实测兼容 0.9.36/0.9.37/0.9.38`), `compat text must match current version: ${err.message}`)
      assert.ok(!err.message.includes("0.1.3 实测兼容"), "不得再写 0.1.3 实测兼容 0.9.29/0.9.30")
      return true
    },
  )
})

// ───────────────────────── 疑似① catch 路径脱敏闭环 ─────────────────────────

const FAKE_TOKEN = "abcdef0123456789abcdef0123456789" // synthetic fixture string, not a real token
const FAKE_OPENID = "SUPERSECRETOPENID1234567890"

test("疑似①：quota catch 路径错误消息脱敏——网关回显 Bearer/长 openid 不进返回值", async () => {
  const dir = tmpDir("s1-quota-echo")
  writeAuth(dir, { "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } } })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => {
    throw new Error(`网关回显请求头 Bearer ${FAKE_TOKEN} 与 ${FAKE_OPENID}`)
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const errText = String(out.accounts[0].error ?? "")
    assert.ok(!errText.includes(FAKE_TOKEN), `完整令牌不得进 error：${errText}`)
    assert.ok(!errText.includes(FAKE_OPENID), `长 openid 不得进 error：${errText}`)
    assert.ok(errText.includes("[已脱敏]"), "要过 sanitize 一道")
    assert.equal(out.accounts[0].code, "error", "分类码仍按原始 err 判（脱敏只影响文案）")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("疑似①：quota 坏 JSON body 含令牌片段——JSON.parse 错误消息不含完整令牌（Node24 片段回显加固）", async () => {
  const dir = tmpDir("s1-quota-badjson")
  writeAuth(dir, { "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } } })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => ({
    ok: true, status: 200,
    text: async () => `Bearer ${FAKE_TOKEN} zzz`, // 坏 JSON：SyntaxError 消息带 ~10 字符原文片段
  }))
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const errText = String(out.accounts[0].error ?? "")
    assert.ok(!errText.includes(FAKE_TOKEN), `完整令牌不得进 error：${errText}`)
    assert.equal(out.accounts[0].code, "error")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("疑似①：probe catch 路径错误消息脱敏——fetch 异常回显 Bearer 令牌不进返回值", async () => {
  const dir = tmpDir("s1-probe-echo")
  writeAuth(dir, { "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } } })
  const stub = stubMarvisDir("s1-probe")
  const fetchImpl = mockFetch(async () => {
    throw new Error(`connect failed, echo: Bearer ${FAKE_TOKEN}`)
  })
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  const errText = String(out.error ?? "")
  assert.ok(!errText.includes(FAKE_TOKEN), `完整令牌不得进 error：${errText}`)
  assert.ok(errText.includes("[已脱敏]"), "要过 sanitize 一道")
  assert.equal(out.code, "error")
})

test("疑似①：sanitizeProbeError 抽到 errors.mjs 共享导出（wallet/probe 同一份脱敏）", () => {
  assert.equal(typeof errorsNS.sanitizeProbeError, "function", "errors.mjs 必须导出 sanitizeProbeError")
  const s = errorsNS.sanitizeProbeError(`Bearer ${FAKE_TOKEN} ${FAKE_OPENID}`)
  assert.ok(!s.includes(FAKE_TOKEN) && !s.includes(FAKE_OPENID))
  assert.ok(s.includes("[已脱敏]"))
})

// ───────────────────────── 疑似④ 跨仓常量漂移守卫（只读 provider） ─────────────────────────

/** 从 provider 源码文本提取未导出的数值常量（只允许数字/下划线/乘法，安全求值） */
function extractConst(src, name) {
  const m = new RegExp(`const ${name} = ([0-9_]+(?:\\s*\\*\\s*[0-9_]+)*)`).exec(src)
  assert.ok(m, `provider 源码要能提取 const ${name}（重构改名时本守卫要跟着更新）`)
  const expr = m[1].replace(/_/g, "")
  assert.ok(/^[\d\s*]+$/.test(expr), "只允许数字与乘法")
  return Function(`return (${expr})`)()
}

test("疑似④：WS_ONLY_SLOTS——tools risk 输出 == provider context.mjs 导出真值", async (t) => {
  assert.ok(existsSync(join(MARVIS_ROOT, "src", "context.mjs")), "平级 magpie-marvis 不存在——跨仓对照守卫不能静默跳过（R7-S2）")
  const mod = await marvisModule("src/context.mjs", {}, ["WS_ONLY_SLOTS"])
  const dir = tmpDir("s4-ws")
  await withEnvCleared(RISK_ENVS, async () => {
    const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, relayProbe: false })
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.deepEqual(out.transport.wsOnlySlots, [...mod.WS_ONLY_SLOTS], "tools WS_ONLY_SLOTS 不得与 provider 漂移")
  })
})

test("疑似④：冷却基数/8h 上限/consensus 默认——tools risk == provider breaker.mjs 常量", async (t) => {
  assert.ok(existsSync(join(MARVIS_ROOT, "src", "breaker.mjs")), "平级 magpie-marvis 不存在——跨仓对照守卫不能静默跳过（R7-S2）")
  const src = readFileSync(join(MARVIS_ROOT, "src", "breaker.mjs"), "utf8")
  const base = extractConst(src, "DEFAULT_COOLDOWN_MS")
  const max = extractConst(src, "MAX_COOLDOWN_MS")
  const consensus = extractConst(src, "DEFAULT_CONSENSUS")
  const windowMs = extractConst(src, "DEFAULT_CONSENSUS_WINDOW_MS")
  const dir = tmpDir("s4-breaker")
  const now = Date.now()
  // 桶 consecutiveOpens=30：公式 base*2^30 必超上限 → cooldownMs 应恰为 MAX（8h 封顶真值）
  writeFileSync(join(dir, "breaker-state.json"), JSON.stringify({
    version: 2,
    accounts: { cap: { consecutiveOpens: 30, openedAt: now - 1000, failures: 5 } },
  }), "utf8")
  await withEnvCleared(RISK_ENVS, async () => {
    const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, relayProbe: false })
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.equal(out.breaker.cooldownBaseMs, base, "冷却基数不得漂移")
    assert.equal(out.breaker.consensus.n, consensus, "consensus 默认不得漂移")
    assert.equal(out.breaker.consensus.windowMs, windowMs, "consensus 窗口不得漂移")
    const cap = out.breaker.buckets.find((b) => b.bucket === "cap")
    assert.equal(cap.cooldownMs, max, "指数退避 8h 上限不得漂移")
    assert.equal(cap.cooldownSource, "formula")
  })
})

test("疑似④：pacing 默认 minMs/jitterMs/idleMs/scope——tools risk == provider pacing.mjs 实例真值", async (t) => {
  assert.ok(existsSync(join(MARVIS_ROOT, "src", "pacing.mjs")), "平级 magpie-marvis 不存在——跨仓对照守卫不能静默跳过（R7-S2）")
  const mod = await marvisModule("src/pacing.mjs", {}, ["createPacing"])
  const dir = tmpDir("s4-pacing")
  await withEnvCleared(RISK_ENVS, async () => {
    // createPacing() 新实例（不碰进程单例），pacingStatus 暴露生效默认值
    const providerDefaults = mod.createPacing().pacingStatus("*")
    const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, relayProbe: false })
    const out = await plugin.tool.marvis_risk_status.execute({}, {})
    assert.deepEqual(out.pacing, {
      minMs: providerDefaults.minMs,
      jitterMs: providerDefaults.jitterMs,
      idleMs: providerDefaults.idleMs,
      scope: providerDefaults.scope,
    }, "pacing 默认值不得与 provider 漂移")
  })
})
