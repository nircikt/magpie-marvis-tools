// risk.mjs —— marvis_risk_status：零网络的熔断 / 节奏 / timing 状态快照
//
// 只读三类本地文件（与 magpie-marvis 同源同格式），不发任何网络请求：
//   · <stableDir>/breaker-state.json  —— 熔断器持久化状态（v2 多桶 / v1 扁平兼容）
//   · openclaw.json                   —— WS 传输模式（relay/off/auto），按 openclaw.mjs
//     的 4 段优先级解析：MARVIS_WS_CONFIG > <marvis根>/native/openclaw.json >
//     <options.nativeDir|env MARVIS_NATIVE_DIR>/openclaw.json > <marvis根>/openclaw.json
//   · <stableDir>/timing.jsonl        —— 每请求分段耗时（最近 N 条统计 p50/p95/错误）；
//     0.1.2 改文件尾倒读（64KB 块 + 字节累积后整体 UTF-8 解码），不足时补读滚动档 timing.jsonl.1
// stableDir 解析与 breaker.mjs / localgateway.mjs 一致：
//   options.nativeDir > env MARVIS_NATIVE_DIR > ~/.magpie-marvis-native（每次调用解析，不缓存）。
//
// 熔断退避 / WS-only 预分流 / 节奏参数的默认值照抄 breaker.mjs / context.mjs / pacing.mjs，
// 但不 import 它们（避免 native SDK 与 globalThis 池的模块级副作用），保持本工具
// 完全自包含、可用 mkdtemp 离线测试。
//
// ⚠ pacing 段是 **env 推导值**，不是进程内实时时间轴（不读 pacing 单例的 lastDispatchAt）；
//   consensus 段表达 0.9.26 的跨账号共因闸配置与「全局桶是否已被共因闸 trip」。

import { existsSync, readFileSync, openSync, readSync, closeSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveMarvisRoot } from "./marvis-src.mjs"
// R12-T5：严格有限数判据（与 wallet/probe 共用）——Number(null/true/[]/"  ") 会伪造 0。
import { finiteNum } from "./envelope.mjs"

const DEFAULT_COOLDOWN_MS = 1_800_000
const MAX_COOLDOWN_MS = 8 * 60 * 60 * 1_000
// R11-D3：照抄 breaker.mjs JITTER_RATIO —— 冷却封顶 8h 后再叠 ±10% jitter，实际最长
//   8.8h。超龄判据必须含 jitter 上限（breaker loadState 同款），否则 8h~8.8h 之间
//   tools 误报 closed、cooldownGuard 放行真实探针（provider 仍保留冷却）。
const JITTER_RATIO = 0.1
const CLOCK_SKEW_MS = 5 * 60 * 1_000
const GLOBAL_BUCKET = "*"
// WS-only 槽位（照抄 context.mjs WS_ONLY_SLOTS）：直连 HTTP 必 400 4130001，只走 WS relay
const WS_ONLY_SLOTS = ["claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4"]
// 共因闸默认值（照抄 breaker.mjs 0.9.26：DEFAULT_CONSENSUS=3，窗口 10 分钟）
const DEFAULT_CONSENSUS = 3
const DEFAULT_CONSENSUS_WINDOW_MS = 10 * 60 * 1_000

function intEnv(name, fallback, { allowZero = false } = {}) {
  const raw = Number.parseInt(String(process.env[name] ?? ""), 10)
  const ok = Number.isFinite(raw) && (allowZero ? raw >= 0 : raw > 0)
  return ok ? raw : fallback
}
function numEnv(name, fallback) {
  const raw = Number.parseFloat(String(process.env[name] ?? ""))
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback
}
function clampInt(v) {
  // R12-T5：旧版 Number(v) 让 true→1、[]→0、"  "→0 冒充计数；只认有限 number/十进制串。
  const n = finiteNum(v)
  return n != null && n >= 0 ? Math.trunc(n) : 0
}
function riskScope() {
  return String(process.env.MARVIS_RISK_SCOPE ?? "").trim().toLowerCase() === "global" ? "global" : "account"
}

/** 稳定资产目录（每次调用解析，测试可改 MARVIS_NATIVE_DIR） */
export function stableDir(options = {}) {
  const explicit = typeof options?.nativeDir === "string" && options.nativeDir.trim()
  if (explicit) return explicit
  const env = process.env.MARVIS_NATIVE_DIR
  if (env && env.trim()) return env
  return join(homedir(), ".magpie-marvis-native")
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return null
  }
}

/** 读熔断状态（v2 多桶 / v1 扁平），归一成桶 map。
 *  R11-D5：lastUpdated 取状态文件 **mtimeMs**（statSync）——provider writeState 从不写
 *  lastUpdated 字段，旧版读 JSON 字段生产恒 null，且 Number(null)=0 过 Number.isFinite
 *  会把「字段缺失」报成 epoch 1970。文件不存在/读不了 → null；守卫只认有限 number。 */
function readBreakerState(dir) {
  const file = join(dir, "breaker-state.json")
  let lastUpdated = null
  try {
    const m = statSync(file).mtimeMs
    if (typeof m === "number" && Number.isFinite(m)) lastUpdated = m
  } catch { /* 文件不存在/读不了 → null */ }
  const data = readJson(file)
  if (!data || typeof data !== "object") return { __meta: { lastUpdated } }
  if (data.version === 2 && data.accounts && typeof data.accounts === "object") {
    const out = { __meta: { lastUpdated } }
    for (const [k, v] of Object.entries(data.accounts)) {
      if (!v || typeof v !== "object") continue
      // 0.1.2：照抄 breaker.mjs 0.8.1 自愈——account 作用域下无 reason 的全局桶
      // 残留冷却只保留计数、丢弃 openedAt，否则诊断把已自愈的桶误报 open/anyOpen。
      if (k === GLOBAL_BUCKET && !v.reason && riskScope() !== "global" && (finiteNum(v.openedAt) ?? 0) > 0) {
        out[k] = { ...v, openedAt: 0, stale: true }
      } else {
        out[k] = v
      }
    }
    return out
  }
  if ("consecutiveOpens" in data || "openedAt" in data || "failures" in data) {
    return {
      __meta: { lastUpdated },
      [GLOBAL_BUCKET]: {
        consecutiveOpens: clampInt(data.consecutiveOpens),
        openedAt: finiteNum(data.openedAt) ?? 0,
        failures: clampInt(data.failures),
        v1: true,
      },
    }
  }
  return { __meta: { lastUpdated } }
}

/** 本次冷却的实际时长：优先用落盘事件里的 cooldownMs（breaker.mjs 开闸时已含 ±10% jitter），
 *  没有事件才回落到公式。否则诊断会系统性提前/延后最多 10% 判 half-open。
 *  0.1.3（B6）：返回 source 标明来源——breaker.mjs 重启后故意把 cooldownMs 留 0 重算
 *  jitter，formula 来源的冷却与进程内真实值最多差 ±10%（进程存活期内 event 来源一致）。 */
function activeCooldownOf(s, base, consecutiveOpens) {
  const events = Array.isArray(s.events) ? s.events : []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (!e || !["open", "reopen", "cross-account"].includes(e.type)) continue
    const ms = finiteNum(e.cooldownMs)
    if (ms != null && ms >= 0) return { ms, source: "event" }
  }
  return { ms: Math.min(base * 2 ** consecutiveOpens, MAX_COOLDOWN_MS), source: "formula" }
}

/** 按 breaker.mjs 的退避公式判定每个桶的状态 */
function breakerBuckets(state, nowMs) {
  const base = intEnv("MARVIS_RISK_COOLDOWN_MS", DEFAULT_COOLDOWN_MS, { allowZero: true })
  return Object.entries(state)
    .filter(([bucket]) => bucket !== "__meta")
    .map(([bucket, s]) => {
    const consecutiveOpens = clampInt(s.consecutiveOpens)
    const failures = clampInt(s.failures)
    let openedAt = clampInt(s.openedAt)
    // 时钟偏移 / 超龄 / v1 残留：忽略活跃冷却，只保留诊断计数（与 breaker.mjs 同语义）。
    // R11-D3：超龄上限含 jitter（MAX_COOLDOWN_MS*(1+JITTER_RATIO)=8.8h），镜像 breaker
    //   loadState 的 C6-9 判据——旧版 age>8h 把 8h~8.8h 的活跃冷却误判成超龄丢弃。
    if (openedAt > 0) {
      const age = nowMs - openedAt
      if (age < -CLOCK_SKEW_MS || age > MAX_COOLDOWN_MS * (1 + JITTER_RATIO) || s.v1) openedAt = 0
    }
    let stateName = "closed"
    let retryAfterMs = 0
    let cooldownMs = 0
    let cooldownSource = ""
    if (openedAt > 0 && base > 0) {
      const cd = activeCooldownOf(s, base, consecutiveOpens)
      cooldownMs = cd.ms
      cooldownSource = cd.source
      const elapsed = nowMs - openedAt
      if (elapsed >= cooldownMs) {
        stateName = "half-open"
      } else {
        stateName = "open"
        retryAfterMs = Math.max(0, cooldownMs - elapsed)
      }
    }
    return {
      bucket,
      label: typeof s.label === "string" && s.label ? s.label : bucket === GLOBAL_BUCKET ? "全局" : bucket,
      state: stateName,
      failures,
      consecutiveOpens,
      openedAt,
      cooldownMs,
      cooldownSource,
      retryAfterMs,
      reason: typeof s.reason === "string" ? s.reason : "",
      stale: Boolean(s.stale),
      // 0.1.1：events[] 只给条数，绝不把整个事件环透传进返回值（真实文件里它是体积大头）
      eventsCount: Array.isArray(s.events) ? s.events.length : 0,
    }
  })
}

/** WS 传输模式 + WS-only 预分流开关（照抄 openclaw.mjs / loader.mjs 语义）。
 *  0.1.1：openclaw.json 按 openclaw.mjs fileConfig() 的 4 段优先级解析，
 *  不再只读 stableDir 一段（否则 npm 侧 native/openclaw.json 生效时诊断失真）。
 *  0.1.3（E10）：去掉未使用的 dir 参数。 */
function transportStatus(options = {}) {
  const marvisRoot = resolveMarvisRoot(options)
  // 0.1.2：第 3 段与 openclaw.mjs 的 NATIVE_DIR 同源；tools 自有 options.nativeDir
  //   优先（诊断可指向任意目录，未设时才完全等同 openclaw.mjs 的 env > <marvis根>/native）
  const nativeDir =
    (typeof options?.nativeDir === "string" && options.nativeDir.trim()) ||
    process.env.MARVIS_NATIVE_DIR?.trim() ||
    join(marvisRoot, "native")
  const candidates = [
    process.env.MARVIS_WS_CONFIG,
    join(marvisRoot, "native", "openclaw.json"),
    join(nativeDir, "openclaw.json"),
    join(marvisRoot, "openclaw.json"),
  ]
  let cfg = {}
  let configFile = ""
  for (const p of candidates) {
    if (!p || !existsSync(p)) continue
    const j = readJson(p)
    if (j && typeof j === "object") {
      cfg = j
      configFile = p
      break
    }
  }
  // 0.1.2：不 trim —— openclaw.mjs 的 env() 只做 String(v)，" relay " 会被归一到 auto；
  //   诊断必须与真实行为一致，不能把带空白的配置报成 relay。
  const fileMode = String(cfg.mode ?? "").toLowerCase()
  const envMode = String(process.env.MARVIS_WS_MODE ?? "").toLowerCase()
  const raw = envMode || fileMode
  const normalized = raw === "remote" ? "relay" : ["relay", "off"].includes(raw) ? raw : "auto"
  const preskipOn = String(process.env.MARVIS_WS_ONLY_PRESKIP ?? "1").trim() !== "0"
  const autoWsOn = String(process.env.MARVIS_AUTO_WS_MODELS ?? "").trim() !== "0"
  return {
    mode: normalized, // relay | off | auto
    fileMode,
    configFile, // 0.1.1：实际命中的配置文件（4 段优先级里第一个存在的）
    envMode,
    override: Boolean(envMode && fileMode && envMode !== fileMode),
    // 0.1.2：照抄 openclaw.mjs buildCfg 全链：
    //   env MARVIS_WS_URL > f.url > env MARVIS_LOCAL_WS > f.relayUrl > 默认
    relayUrl: String(
      process.env.MARVIS_WS_URL ||
      cfg.url ||
      process.env.MARVIS_LOCAL_WS ||
      cfg.relayUrl ||
      "ws://127.0.0.1:10123/",
    ),
    wsOnlyPreskip: preskipOn && autoWsOn,
    wsOnlyPreskipEnv: String(process.env.MARVIS_WS_ONLY_PRESKIP ?? "1"),
    autoWsModels: autoWsOn,
    wsOnlySlots: WS_ONLY_SLOTS,
  }
}

/** 本地 TCP 探针：ws://relay 可达性（只连本机端口，零上游请求）。
 *  0.1.3（D2）：probe 的 WS-only note 承诺「relay 可达性可用 risk_status transport 段查看」，
 *  transport 此前只有配置没有可达性——补上。 */
async function relayProbe(url, timeoutMs = 800) {
  try {
    const u = new URL(String(url).replace(/^ws/i, "http"))
    const host = u.hostname || "127.0.0.1"
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80)
    const t0 = Date.now()
    const reachable = await new Promise((resolve) => {
      const sock = createConnection({ host, port })
      const done = (v) => {
        try { sock.destroy() } catch { /* 已关 */ }
        resolve(v)
      }
      sock.setTimeout(timeoutMs, () => done(false))
      sock.once("connect", () => done(true))
      sock.once("error", () => done(false))
    })
    return { reachable, ms: Date.now() - t0 }
  } catch {
    return { reachable: false, ms: 0 }
  }
}

/** 节奏闸参数（0.1.3：注释与实现对齐——本工具只读 env 推导，从不 import pacing.mjs；
 *  默认值跟 pacing.mjs 走：0.9.30 起默认 account。不读进程单例的实时时间轴） */
function pacingParams() {
  const minMs = numEnv("MARVIS_MIN_REQUEST_INTERVAL_MS", 800)
  const jitterMs = numEnv("MARVIS_REQUEST_JITTER_MS", 400)
  const idleMs = numEnv("MARVIS_PACING_IDLE_MS", minMs * 2)
  const scope = String(process.env.MARVIS_PACING_SCOPE ?? "").trim().toLowerCase() === "global" ? "global" : "account"
  return { minMs, jitterMs, idleMs, scope }
}

/** 最近-rank 百分位：升序后取第 ceil(q*n) 个（1-based） */
function percentile(sortedAsc, q) {
  const n = sortedAsc.length
  if (n === 0) return null
  const idx = Math.max(0, Math.min(n - 1, Math.ceil(q * n) - 1))
  return sortedAsc[idx]
}

/** 0.1.2：从文件尾按 64KB 块倒读最近 limit 条完整行。
 *  字节级累积后再整体解码（Buffer.concat → utf8），避免跨块切断多字节 UTF-8
 *  产生 U+FFFD 静默乱码；返回时间正序的可解析记录数组，坏行/半行跳过。 */
function tailRecords(file, limit) {
  const out = []
  if (!existsSync(file)) return out
  let fd = null
  try {
    fd = openSync(file, "r")
    const size = statSync(file).size
    const CHUNK = 64 * 1024
    let pos = size
    /** @type {Buffer[]} 按文件正序累积的尾部块 */
    const bufs = []
    while (pos > 0 && out.length < limit) {
      const start = Math.max(0, pos - CHUNK)
      const len = pos - start
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, start)
      bufs.unshift(buf)
      const text = Buffer.concat(bufs).toString("utf8")
      const lines = text.split("\n")
      // 未到文件头时第一段可能是半行，不参与解析；到文件头后全部完整
      const complete = start === 0 ? lines : lines.slice(1)
      out.length = 0
      for (let i = complete.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const line = complete[i].trim()
        if (!line) continue
        try {
          const r = JSON.parse(line)
          if (r && typeof r === "object") out.push(r)
        } catch {
          /* 坏行跳过 */
        }
      }
      pos = start
      if (start === 0) break
    }
  } catch {
    /* 读不了就返回已采集部分 */
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* 已关 */
      }
    }
  }
  out.reverse() // 恢复时间正序
  return out
}

/** 读 timing.jsonl 最近 limit 条可解析记录，统计 p50/p95/错误分布。
 *  0.1.1：主档不足 limit 时补读滚动档 timing.jsonl.1（刚滚动过不再 sampled 偏少）。 */
function timingStats(dir, limit) {
  const file = join(dir, "timing.jsonl")
  const empty = {
    sampled: 0, p50_total_ms: null, p95_total_ms: null, p50_ttfb_ms: null, p95_ttfb_ms: null,
    errors: 0, errorRate: 0, byType: Object.create(null), byStatus: Object.create(null), window: { first: null, last: null },
  }
  if (!existsSync(file)) return empty
  let recs = tailRecords(file, limit)
  if (recs.length < limit) {
    const older = tailRecords(join(dir, "timing.jsonl.1"), limit - recs.length)
    if (older.length) recs = older.concat(recs)
  }
  if (recs.length === 0) return empty
  // R10-S2: only expose risk fields actually present in the timing records.
  // The current provider requestlog.mjs does NOT write them, so the default is
  // null (unknown), never a guessed code or retry value.
  const firstPresent = (key, check) => {
    for (let i = recs.length - 1; i >= 0; i -= 1) {
      const v = recs[i]?.[key]
      if (check(v)) return v
    }
    return null
  }
  // R12-T5：旧版 Number(r.total_ms) 让 null→0、true→1、[]→0、"  "→0 全部过
  //   Number.isFinite，伪造出 0 毫秒样本把 p50/p95 拉低（诊断谎报「上游很快」）。
  //   只认有限 number 或纯十进制串，且耗时不可能为负。
  const msSamples = (key) => recs
    .map((r) => finiteNum(r?.[key]))
    .filter((n) => n != null && n >= 0)
    .sort((a, b) => a - b)
  const totals = msSamples("total_ms")
  const ttfbs = msSamples("ttfb_ms")
  // 0.1.4（第六轮 T6-3）：计数 map 必须无原型链——普通对象下 err_type="__proto__" 的
  //   赋值被 Object.prototype 的 setter 吞（计数丢失）、"constructor" 初值是 Object
  //   函数被字符串拼接（计数污染）。Object.create(null) 让任意 err_type 都是 own 数据键。
  const byType = Object.create(null)
  const byStatus = Object.create(null)
  let errors = 0
  for (const r of recs) {
    const status = finiteNum(r.status) ?? 0
    const errType = String(r.err_type ?? "")
    const isErr = status >= 400 || errType !== ""
    if (isErr) {
      errors += 1
      const t = errType || `http_${status}`
      byType[t] = (byType[t] ?? 0) + 1
      byStatus[String(status)] = (byStatus[String(status)] ?? 0) + 1
    }
  }
  const n = recs.length
  return {
    sampled: n,
    p50_total_ms: percentile(totals, 0.5),
    p95_total_ms: percentile(totals, 0.95),
    p50_ttfb_ms: percentile(ttfbs, 0.5),
    p95_ttfb_ms: percentile(ttfbs, 0.95),
    errors,
    errorRate: n ? Math.round((errors / n) * 10000) / 100 : 0,
    byType,
    byStatus,
    window: { first: recs[0]?.t ?? null, last: recs[n - 1]?.t ?? null },
    rawRiskCode: firstPresent("rawRiskCode", (v) => typeof v === "string" && Boolean(v)),
    // R12-T5b：旧版 Number.isFinite(Number(v)) 让 true→1、[]→0、"  "→0 冒充秒数，
    //   且 firstPresent 返回**原始值**（布尔/数组/空白直接漏进诊断）。改为归一后的有限数。
    retryAfter: (() => {
      for (let i = recs.length - 1; i >= 0; i -= 1) {
        const n = finiteNum(recs[i]?.retryAfter)
        if (n != null && n >= 0) return n
      }
      return null
    })(),
  }
}

/**
 * @param {{limit?:number}} args
 * @param {{abort?:AbortSignal}} ctx 零网络，abort 仅用于提前退出（本工具不做网络等待）
 * @param {object} options nativeDir 等
 */
export async function executeRisk(args = {}, ctx = {}, options = {}) {
  if (ctx.abort?.aborted) {
    throw Object.assign(new Error("已取消"), { status: 400, code: "cancelled" })
  }
  // 0.1.3（A4）：limit 传 null（宿主预校验之外的手工校验）不得被 Number(null)=0 钳成 1
  //   ——先落默认 50；非法非空值（NaN）才回落默认。
  // R13-T9：Number(true)=1、Number([1])=1、Number("0x1")=1 都会把坏形状钳成合法样本数
  //   （采样 1 条被当统计结论）。只认有限 number 或纯十进制串，其余一律默认 50。
  const rawLimit = args.limit
  let n = NaN
  if (typeof rawLimit === "number") n = Number.isFinite(rawLimit) ? rawLimit : NaN
  else if (typeof rawLimit === "string" && /^[+-]?\d+$/.test(rawLimit.trim())) n = Number(rawLimit.trim())
  const limit = Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(200, Math.trunc(n))) : 50
  const dir = stableDir(options)
  const nowMs = Date.now()
  const rawBreakerState = readBreakerState(dir)
  const buckets = breakerBuckets(rawBreakerState, nowMs)
  const open = buckets.filter((b) => b.state === "open")
  // 0.1.1：共因闸（0.9.26 最关键的语义）——配置 + 全局桶是否已被 trip。
  //   breaker.mjs 里只有 trip()（跨账号共因）产生的全局冷却带 reason；
  //   据此判定「全局桶 open（冷却未到期）且 reason 非空」= 共因闸已升级为通道级冷却。
  //   half-open 表示冷却已到期、breaker 正在放行探测请求，不能再报 tripped。
  const consensusN = intEnv("MARVIS_RISK_CONSENSUS", DEFAULT_CONSENSUS, { allowZero: true })
  const globalBucket = buckets.find((b) => b.bucket === GLOBAL_BUCKET)
  const consensusTripped = Boolean(globalBucket && globalBucket.state === "open" && globalBucket.reason)
  const transport = transportStatus(options)
  // 0.1.3（D2）：relay 可达性 = 本地 TCP 连 relayUrl 的 host:port（零上游）。
  //   options.relayProbe === false 可关（测试隔离本机环境）。
  let relayReachable = null
  let relayProbeMs = null
  if (options?.relayProbe !== false) {
    const probe = await relayProbe(transport.relayUrl)
    relayReachable = probe.reachable
    relayProbeMs = probe.ms
  }
  return {
    source: "local-files",
    network: false,
    dir,
    breaker: {
      // R10-S2: explicit snapshot semantics. This tool reads a local file once;
      // it is NOT the live breaker singleton, so the status is intentionally stale.
      source: "breaker_snapshot",
      stale: true,
      lastUpdated: rawBreakerState.__meta?.lastUpdated ?? null,
      cooldownBaseMs: intEnv("MARVIS_RISK_COOLDOWN_MS", DEFAULT_COOLDOWN_MS, { allowZero: true }),
      threshold: intEnv("MARVIS_RISK_THRESHOLD", 5),
      scope: String(process.env.MARVIS_RISK_SCOPE ?? "").trim().toLowerCase() === "global" ? "global" : "account",
      anyOpen: open.length > 0,
      openBuckets: open.length,
      consensus: {
        n: consensusN,
        windowMs: intEnv("MARVIS_RISK_WINDOW_MS", DEFAULT_CONSENSUS_WINDOW_MS),
        enabled: consensusN > 0,
        tripped: consensusTripped,
        globalRetryAfterMs: globalBucket?.retryAfterMs ?? 0,
      },
      buckets,
    },
    transport: { ...transport, relayReachable, relayProbeMs },
    pacing: pacingParams(),
    timing: timingStats(dir, limit),
  }
}

/**
 * 0.1.3（B1）：probe 冷却护栏——全局共因闸或本账号桶仍在冷却时不放行真实请求
 * （BUG #7 设备级风控下，风控期继续撞探针只会加重风控）。零网络。
 * @returns {null | {tripped:true, retryAfterMs:number, reason:string}}
 */
export function cooldownGuard(options = {}, openid = "") {
  const dir = stableDir(options)
  const buckets = breakerBuckets(readBreakerState(dir), Date.now())
  const global = buckets.find((b) => b.bucket === GLOBAL_BUCKET)
  // R9-B1：scope=global 时 openBreaker 把失败开闸写进 "*" 桶且不写 tripReason——
  //   全局桶 open 即冷却（与 breaker.mjs 语义对齐），不能因缺 reason 放行真实探针；
  //   account 作用域保持原语义（无 reason 残留已被 readBreakerState 自愈成 closed）。
  if (global && global.state === "open" && (global.reason || riskScope() === "global")) {
    const reason = global.reason
      ? `全局共因闸（${global.reason}）`
      : "全局熔断冷却（MARVIS_RISK_SCOPE=global）"
    return { tripped: true, retryAfterMs: global.retryAfterMs, reason }
  }
  // 与 breaker.mjs accountKeyOf 同算法：sha256(openid).slice(0,12)
  const key = String(openid ?? "").trim()
    ? createHash("sha256").update(String(openid).trim()).digest("hex").slice(0, 12)
    : ""
  const acct = key ? buckets.find((b) => b.bucket === key) : null
  if (acct && acct.state === "open") {
    return { tripped: true, retryAfterMs: acct.retryAfterMs, reason: `账号 ${acct.label} 熔断冷却` }
  }
  return null
}