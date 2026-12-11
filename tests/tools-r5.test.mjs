// tests/tools-r5.test.mjs —— 第五轮审计修复回归（B1/B2/B3/B9/W1/W6 + 轻微）
//
// 全离线：fetch 一律 mock，凭据/状态全部 mkdtemp 夹具，MAGPIE_CONFIG/XDG_CONFIG_HOME
// 指向临时目录——绝不读真实 ~/.config/magpie，绝不发真实上游请求。
// 红→绿自证：把本文件放进「修复前（HEAD）源码」的 %TEMP% 副本跑，对应用例应红。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { getEventListeners } from "node:events"

import * as entry from "../index.mjs"
// 命名空间导入：HEAD 副本没有 magpieConfigDir 导出时只红相关用例，不炸整个文件
import * as accountsNS from "../src/accounts.mjs"
import { errorCode } from "../src/errors.mjs"
import { mergeSignal } from "../src/signal.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")
const MARVIS_ROOT = join(ROOT, "..", "magpie-marvis")

/** 与 tools-behavior.test.mjs 同口径：随机 uskey 兜底 + 假 qimei，不碰 DLL、不出网 */
const EMPTY_NATIVE = mkdtempSync(join(tmpdir(), "tmp-marvis-r5-native-"))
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
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-r5-${tag}-`))
  t0.push(d)
  return d
}
function writeAuth(dir, entries) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
}
function writeProbeAuth(dir) {
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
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
/** 最小 marvis 桩目录：context/protocol/directnet 齐备，可定制归一/签名实现 */
function stubMarvisDir(tag, { llmHeadersImpl, canonicalImpl, directPostImpl } = {}) {
  const stub = tmpDir(`stub-${tag}`)
  mkdirSync(join(stub, "src", "marvis"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"),
    `export const BASE_V1="https://stub.example/v1";
     export const DISPLAY_BY_SLOT={"main-auto":"deepseek-v4-1-flash-261017"};
     export const expectedServedModel=()=>"deepseek-v4-1-flash-261017";
     export const canonicalModelId=${canonicalImpl ?? "(m)=>m"};
     export const isWsOnlySlot=()=>false;`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "protocol.mjs"),
    `export const llmHeaders=${llmHeadersImpl ?? "async()=>({})"};`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `export const directPost=${directPostImpl ?? "async()=>{throw new Error('directPost 不应被调用')}"};`, "utf8")
  return stub
}
/** 临时改 MAGPIE_CONFIG / XDG_CONFIG_HOME（undefined=删除），finally 恢复 */
async function withConfigEnv({ magpie, xdg }, fn) {
  const saved = { MAGPIE_CONFIG: process.env.MAGPIE_CONFIG, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  if (magpie === undefined) delete process.env.MAGPIE_CONFIG
  else process.env.MAGPIE_CONFIG = magpie
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = xdg
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// ───────────────────────── B1 配置目录解析 ─────────────────────────

test("B1：ctx.directory 无 plugin-auth.json 时回退 MAGPIE_CONFIG 读账号（生产语义，quota/probe/login 全受益）", async () => {
  const cfg = tmpDir("b1-cfg")
  writeAuth(cfg, {
    "marvis#prod": { type: "oauth", key: "TOKEN-prod", refresh: "r", accountId: "Prod", metadata: { openid: "openidPROD123456", guid: "g" } },
  })
  const workdir = tmpDir("b1-work") // 会话工作目录：没有 plugin-auth.json
  await withConfigEnv({ magpie: cfg, xdg: undefined }, async () => {
    const acc = accountsNS.readMarvisAccounts(workdir)
    assert.equal(acc.list.length, 1, "回退配置目录必须读到账号（旧版恒 0 → 生产恒 400）")
    assert.equal(acc.file, join(cfg, "plugin-auth.json"), "file 反映真实解析路径")
    const rec = accountsNS.readMarvisRecords(workdir)
    assert.equal(rec.list.length, 1)
    assert.equal(rec.file, join(cfg, "plugin-auth.json"))
    // directory 缺省同样回退
    assert.equal(accountsNS.readMarvisAccounts(undefined).list.length, 1)
    // quota 端到端（mock fetch）：旧版在这里恒 400「没找到账号」
    const realFetch = globalThis.fetch
    globalThis.fetch = mockFetch(async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ data: { total_tokens: "9", used_tokens: "1", avail_tokens: "8" } }),
    }))
    try {
      const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
      const out = await plugin.tool.marvis_quota.execute({}, { directory: workdir })
      assert.equal(out.count, 1)
      assert.equal(out.accounts[0].avail, 8)
    } finally {
      globalThis.fetch = realFetch
    }
    // login_status 端到端：旧版 count=0
    const plugin2 = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const ls = await plugin2.tool.marvis_login_status.execute({}, { directory: workdir })
    assert.equal(ls.count, 1)
    assert.equal(ls.usableCount, 1)
    // probe 端到端（mock fetch，零真实请求）
    const fetchImpl = mockFetch(async () => streamResponse("deepseek-v4-1-flash-261017"))
    const plugin3 = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
    const pr = await plugin3.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: workdir })
    assert.equal(pr.ok, true)
    assert.equal(fetchImpl.calls.length, 1)
  })
})

test("B1：directory 含 plugin-auth.json 时优先用 directory（测试注入/显式覆盖不被回退破坏）", async () => {
  const cfg = tmpDir("b1-cfg2")
  writeAuth(cfg, { "marvis#cfg": { access: "TOKEN-cfg", accountId: "Cfg", metadata: { openid: "openidCFG" } } })
  const dir = tmpDir("b1-dir2")
  writeAuth(dir, { "marvis#inj": { access: "TOKEN-inj", accountId: "Inj", metadata: { openid: "openidINJ" } } })
  await withConfigEnv({ magpie: cfg }, async () => {
    const acc = accountsNS.readMarvisAccounts(dir)
    assert.equal(acc.file, join(dir, "plugin-auth.json"))
    assert.deepEqual(acc.list.map((a) => a.displayName), ["Inj"])
    const rec = accountsNS.readMarvisRecords(dir)
    assert.deepEqual(rec.list.map((a) => a.displayName), ["Inj"])
  })
})

test("B1：magpieConfigDir 优先级 MAGPIE_CONFIG > XDG_CONFIG_HOME/magpie > ~/.config/magpie", async () => {
  const { magpieConfigDir } = accountsNS
  assert.equal(typeof magpieConfigDir, "function", "必须导出 magpieConfigDir")
  const explicit = tmpDir("b1-explicit")
  const xdg = tmpDir("b1-xdg")
  const xdgCfg = join(xdg, "magpie")
  writeAuth(xdgCfg, { "marvis#xdg": { access: "TOKEN-xdg", accountId: "Xdg", metadata: { openid: "openidXDG" } } })
  await withConfigEnv({ magpie: explicit, xdg }, async () => {
    assert.equal(magpieConfigDir(), explicit)
  })
  await withConfigEnv({ magpie: undefined, xdg }, async () => {
    assert.equal(magpieConfigDir(), xdgCfg)
    const workdir = tmpDir("b1-xdg-work")
    const acc = accountsNS.readMarvisAccounts(workdir)
    assert.deepEqual(acc.list.map((a) => a.displayName), ["Xdg"], "XDG 回退端到端可读")
  })
  await withConfigEnv({ magpie: undefined, xdg: undefined }, async () => {
    assert.equal(magpieConfigDir(), join(homedir(), ".config", "magpie"))
  })
})

test("B1：MAGPIE_CONFIG 指向空配置目录 → 空 list（测试隔离，不读真实账号）", async () => {
  const emptyCfg = tmpDir("b1-empty")
  const workdir = tmpDir("b1-empty-work")
  await withConfigEnv({ magpie: emptyCfg }, async () => {
    const acc = accountsNS.readMarvisAccounts(workdir)
    assert.deepEqual(acc.list, [])
    assert.equal(acc.file, join(emptyCfg, "plugin-auth.json"))
    assert.deepEqual(accountsNS.readMarvisRecords(workdir).list, [])
  })
})

// ────────────────────────── B2 errorCode 三盲区 ─────────────────────────

test("B2a：errorCode 读 cause.code/err.code——fetch failed 不再误归 error", () => {
  const node = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
  })
  assert.equal(errorCode(node), "net_econnrefused")
  const bun = Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "ECONNRESET" })
  assert.equal(errorCode(bun), "net_econnreset")
  const causeOnlyMsg = Object.assign(new TypeError("fetch failed"), { cause: new Error("getaddrinfo ENOTFOUND api.example") })
  assert.equal(errorCode(causeOnlyMsg), "net_enotfound")
  // 对照：message 自带 errno 的旧路径不变；ETIMEDOUT 不被吞成 timeout
  assert.equal(errorCode(new Error("read ECONNRESET")), "net_econnreset")
  assert.equal(errorCode(new Error("connect ETIMEDOUT 1.2.3.4:443")), "net_etimedout")
})

test("B2b：errorCode 中文看门狗文案归 timeout（TTFB/connect/空闲/流式空闲）", () => {
  assert.equal(errorCode(new Error("上游 30000ms 无响应头（TTFB 超时）")), "timeout")
  assert.equal(errorCode(new Error("上游 8000ms 未建立连接（connect 超时）")), "timeout")
  assert.equal(errorCode(new Error("上游 15000ms 无数据（空闲超时）")), "timeout")
  assert.equal(errorCode(new Error("上游 20000ms 无有效 data: 帧（流式空闲超时；keepalive 注释不续期）")), "timeout")
  // 对照：英文 TimeoutError / 用户取消口径不变
  assert.equal(errorCode(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), "timeout")
  assert.equal(errorCode(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), "aborted")
})

test("B2c：errorCode 读 err.reason——AbortError 外壳带 TimeoutError reason 归 timeout", () => {
  const wrapped = Object.assign(new Error("This operation was aborted"), {
    name: "AbortError",
    reason: Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
  })
  assert.equal(errorCode(wrapped), "timeout")
  assert.equal(errorCode(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), "aborted")
})

test("B2c：probe 本地预算到期归 timeout 而非 aborted（directPost onAbort 恒造 AbortError 语义）", async (t) => {
  const dir = tmpDir("b2-budget")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("b2-budget", { llmHeadersImpl: "async()=>{ globalThis.__r5Advance?.(); return {}; }" })
  const realNow = Date.now
  const base = realNow()
  let offset = 0
  Date.now = () => base + offset
  t.after(() => { Date.now = realNow; delete globalThis.__r5Advance })
  globalThis.__r5Advance = () => { offset += 44_000 } // 签名后剩 1000ms（>500 阈值，会发请求）
  // 模拟 directPost：abort 时恒造 name:AbortError，无视 signal.reason
  const fetchImpl = mockFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))
    }, { once: true })
  }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(out.code, "timeout", "预算到期是 timeout，不得误读成用户取消")
  assert.equal(out.served, null)
})

test("B2c：probe 用户真取消仍归 aborted（不与预算超时混淆）", async () => {
  const dir = tmpDir("b2-cancel")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("b2-cancel")
  const fetchImpl = mockFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))
    }, { once: true })
  }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl })
  const ctl = new AbortController()
  const pending = plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir, abort: ctl.signal })
  setTimeout(() => ctl.abort(), 60)
  const out = await pending
  assert.equal(out.code, "aborted")
})

test("B2b：quota 上游中文 TTFB 超时错误归 timeout（旧版误归 error）", async () => {
  const dir = tmpDir("b2-quota-ttfb")
  writeAuth(dir, { "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } } })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => { throw new Error("上游 30000ms 无响应头（TTFB 超时）") })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.accounts[0].code, "timeout")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("B2a：quota 原生 fetch failed+cause.code 归 net_*（旧版误归 error）", async () => {
  const dir = tmpDir("b2-quota-cause")
  writeAuth(dir, { "marvis#a": { accountId: "A", access: "TOKEN-a", metadata: { openid: "openidA" } } })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => {
    throw Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
    })
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.accounts[0].code, "net_econnrefused")
  } finally {
    globalThis.fetch = realFetch
  }
})

// ───────────────────────── B3 原型链守卫 ─────────────────────────

test("B3：probe 'toString'/'constructor' 等原型键 → 400 零请求（真实 marvis 归一返回函数）", async () => {
  const dir = tmpDir("b3-proto")
  writeProbeAuth(dir)
  const fetchImpl = mockFetch(async () => streamResponse("x"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl })
  for (const m of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
    await assert.rejects(
      () => plugin.tool.marvis_probe.execute({ model: m, acknowledge: true }, { directory: dir }),
      (err) => err.status === 400,
      `${m} 必须 400 拒发`,
    )
  }
  assert.equal(fetchImpl.calls.length, 0, "原型键不得发缺 model 的真实请求")
})

test("B3：归一返回字符串也拦原型键（Object.hasOwn 守卫）；正常返回可 JSON 序列化", async () => {
  const dir = tmpDir("b3-stub")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("b3-stub", { canonicalImpl: "(m)=>m" }) // 模拟 provider 修好后原样返回字符串
  const fetchImpl = mockFetch(async () => streamResponse("deepseek-v4-1-flash-261017"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl })
  for (const m of ["toString", "constructor"]) {
    await assert.rejects(
      () => plugin.tool.marvis_probe.execute({ model: m, acknowledge: true }, { directory: dir }),
      (err) => err.status === 400,
      `${m} 必须 400 拒发`,
    )
  }
  assert.equal(fetchImpl.calls.length, 0)
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(out.ok, true)
  const round = JSON.parse(JSON.stringify(out))
  assert.equal(round.model, "main-auto", "model 键不得被 JSON.stringify 丢掉")
  assert.equal(round.slot, "main-auto")
})

// ───────────────────────── B9 坏槽显示名 ─────────────────────────

test("B9/R9-B4：readMarvisRecords 无 openid 坏槽 displayName 回退 maskId(key 去前缀)（可区分且不落 openid 明文）", () => {
  const dir = tmpDir("b9-records")
  writeAuth(dir, {
    "marvis#bad1": { type: "oauth", metadata: {} },
    "marvis#bad2": { type: "oauth", metadata: {} },
    "marvis#named": { type: "oauth", accountId: "Named", metadata: { openid: "openidNAMED12345" } },
    "marvis#masked": { type: "oauth", key: "TOKEN-m", metadata: { openid: "openidMASKED123456" } },
  })
  const { list } = accountsNS.readMarvisRecords(dir)
  const bad1 = list.find((a) => a.key === "marvis#bad1")
  const bad2 = list.find((a) => a.key === "marvis#bad2")
  // R9-B4：旧断言锁的是回退完整 key（marvis#bad1）——key 形如 marvis#<openid>，
  // 会暴露 openid 明文；现回退 maskId(key 去前缀)，短后缀原样、长 openid 首4尾4。
  assert.equal(bad1.displayName, "bad1")
  assert.equal(bad2.displayName, "bad2")
  assert.notEqual(bad1.displayName, bad2.displayName, "坏槽必须可区分")
  assert.equal(list.find((a) => a.key === "marvis#named").displayName, "Named", "accountId 优先不变")
  assert.equal(list.find((a) => a.key === "marvis#masked").displayName, "open…3456", "有 openid 仍走脱敏标签")
})

// ───────────────────────── W1 mergeSignal 兜底泄漏 ─────────────────────────

test("W1：mergeSignal 兜底——deadline 触发后摘宿主监听并保留 TimeoutError reason", async () => {
  const savedAny = AbortSignal.any
  delete AbortSignal.any
  try {
    const ctl = new AbortController()
    const s = mergeSignal(ctl.signal, 40)
    assert.equal(getEventListeners(ctl.signal, "abort").length, 1)
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(s.aborted, true)
    assert.equal(s.reason?.name, "TimeoutError", "保留 deadline 的 reason（旧版裸 abort() 丢掉）")
    assert.equal(getEventListeners(ctl.signal, "abort").length, 0, "settle 后摘掉宿主监听（泄漏修复）")
    ctl.abort() // 之后宿主再取消：不应再有 forward 运行
    assert.equal(s.reason?.name, "TimeoutError", "reason 不被后置宿主取消改写")
  } finally {
    AbortSignal.any = savedAny
  }
})

test("W1：mergeSignal 兜底——宿主取消后摘 deadline 监听并保留用户 reason", async () => {
  const savedAny = AbortSignal.any
  const realTimeout = AbortSignal.timeout
  let captured = null
  AbortSignal.timeout = (ms) => { captured = realTimeout(ms); return captured }
  delete AbortSignal.any
  try {
    const ctl = new AbortController()
    const s = mergeSignal(ctl.signal, 60_000)
    assert.equal(getEventListeners(captured, "abort").length, 1)
    const reason = new Error("user-cancel-reason")
    ctl.abort(reason)
    assert.equal(s.aborted, true)
    assert.equal(s.reason, reason, "保留宿主取消 reason")
    assert.equal(getEventListeners(captured, "abort").length, 0, "settle 后摘掉 deadline 监听（泄漏修复）")
    assert.equal(getEventListeners(ctl.signal, "abort").length, 0, "宿主侧 once 自摘")
  } finally {
    AbortSignal.any = savedAny
    AbortSignal.timeout = realTimeout
  }
})

// ───────────────────────── W6 版本同步 ─────────────────────────

test("W6：package.json / README「当前版本」/ CHANGELOG 顶版本三处同步", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8")
  const rm = readme.match(/当前版本\s*\*\*(\d+\.\d+\.\d+)\*\*/)
  assert.ok(rm, "README 要有「当前版本 **X**」")
  assert.equal(rm[1], pkg.version)
  const cm = changelog.match(/^##\s+(\d+\.\d+\.\d+)/m)
  assert.ok(cm, "CHANGELOG 顶要有「## X」")
  assert.equal(cm[1], pkg.version)
})

// ───────────────────────── 轻微：文案准确性 ─────────────────────────

test("轻微：probe budget_exhausted note 阈值准确（≥44.5s，不是 ≥45s）", async (t) => {
  const dir = tmpDir("m-note")
  writeProbeAuth(dir)
  const stub = stubMarvisDir("m-note", { llmHeadersImpl: "async()=>{ globalThis.__r5Advance?.(); return {}; }" })
  const realNow = Date.now
  const base = realNow()
  let offset = 0
  Date.now = () => base + offset
  t.after(() => { Date.now = realNow; delete globalThis.__r5Advance })
  globalThis.__r5Advance = () => { offset += 44_600 } // 剩 400ms ≤ 500 → budget_exhausted
  const fetchImpl = mockFetch(async () => streamResponse("x"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
  assert.equal(out.code, "budget_exhausted")
  assert.equal(fetchImpl.calls.length, 0)
  assert.ok(String(out.note).includes("44.5"), `note 要写准确阈值 44.5s，实际：${out.note}`)
})

test("轻微：login_status 可续期提示兼容老 oauth+access 形状", async () => {
  const dir = tmpDir("m-login")
  writeAuth(dir, {
    "marvis#old": { type: "oauth", access: "TOKEN-old", refresh: "r-old", accountId: "Old", metadata: { openid: "openidOLD123456" } },
    "marvis#new": { type: "oauth", key: "TOKEN-new", refresh: "r-new", accountId: "New", metadata: { openid: "openidNEW123456" } },
  })
  const plugin = await entry.MarvisToolsPlugin({}, {})
  const out = await plugin.tool.marvis_login_status.execute({}, { directory: dir })
  const old = out.accounts.find((a) => a.displayName === "Old")
  const nw = out.accounts.find((a) => a.displayName === "New")
  assert.ok(old.hints.some((h) => h.includes("oauth + access + refresh")), "老形状提示要写 access")
  assert.ok(nw.hints.some((h) => h.includes("oauth + key + refresh")), "新形状提示写 key")
})