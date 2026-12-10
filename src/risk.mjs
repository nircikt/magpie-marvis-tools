// risk.mjs —— marvis_risk_status：零网络的熔断 / 节奏 / timing 状态快照
//
// 只读三类本地文件（与 magpie-marvis 同源同格式），不发任何网络请求：
//   · <stableDir>/breaker-state.json  —— 熔断器持久化状态（v2 多桶 / v1 扁平兼容）
//   · <stableDir>/openclaw.json       —— WS 传输模式（relay/off/auto）
//   · <stableDir>/timing.jsonl        —— 每请求分段耗时（最近 N 条统计 p50/p95/错误）
// stableDir 解析与 breaker.mjs / localgateway.mjs 一致：
//   options.nativeDir > env MARVIS_NATIVE_DIR > ~/.magpie-marvis-native（每次调用解析，不缓存）。
//
// 熔断退避 / WS-only 预分流 / 节奏参数的默认值照抄 breaker.mjs / context.mjs / pacing.mjs，
// 但不 import 它们（避免 native SDK 与 globalThis 池的模块级副作用），保持本工具
// 完全自包含、可用 mkdtemp 离线测试。

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const DEFAULT_COOLDOWN_MS = 1_800_000
const MAX_COOLDOWN_MS = 8 * 60 * 60 * 1_000
const CLOCK_SKEW_MS = 5 * 60 * 1_000
const GLOBAL_BUCKET = "*"
// WS-only 槽位（照抄 context.mjs WS_ONLY_SLOTS）：直连 HTTP 必 400 4130001，只走 WS relay
const WS_ONLY_SLOTS = ["claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4"]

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
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0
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

/** 读熔断状态（v2 多桶 / v1 扁平），归一成桶 map */
function readBreakerState(dir) {
  const data = readJson(join(dir, "breaker-state.json"))
  if (!data || typeof data !== "object") return {}
  if (data.version === 2 && data.accounts && typeof data.accounts === "object") {
    const out = {}
    for (const [k, v] of Object.entries(data.accounts)) {
      if (v && typeof v === "object") out[k] = v
    }
    return out
  }
  if ("consecutiveOpens" in data || "openedAt" in data || "failures" in data) {
    return {
      [GLOBAL_BUCKET]: {
        consecutiveOpens: clampInt(data.consecutiveOpens),
        openedAt: Number.isFinite(Number(data.openedAt)) ? Number(data.openedAt) : 0,
        failures: clampInt(data.failures),
        v1: true,
      },
    }
  }
  return {}
}

/** 按 breaker.mjs 的退避公式判定每个桶的状态 */
function breakerBuckets(state, nowMs) {
  const base = intEnv("MARVIS_RISK_COOLDOWN_MS", DEFAULT_COOLDOWN_MS, { allowZero: true })
  return Object.entries(state).map(([bucket, s]) => {
    const consecutiveOpens = clampInt(s.consecutiveOpens)
    const failures = clampInt(s.failures)
    let openedAt = clampInt(s.openedAt)
    // 时钟偏移 / 超龄 / v1 残留：忽略活跃冷却，只保留诊断计数（与 breaker.mjs 同语义）
    if (openedAt > 0) {
      const age = nowMs - openedAt
      if (age < -CLOCK_SKEW_MS || age > MAX_COOLDOWN_MS || s.v1) openedAt = 0
    }
    let stateName = "closed"
    let retryAfterMs = 0
    if (openedAt > 0 && base > 0) {
      const capped = Math.min(base * 2 ** consecutiveOpens, MAX_COOLDOWN_MS)
      const elapsed = nowMs - openedAt
      if (elapsed >= capped) {
        stateName = "half-open"
      } else {
        stateName = "open"
        retryAfterMs = Math.max(0, capped - elapsed)
      }
    }
    return {
      bucket,
      label: typeof s.label === "string" && s.label ? s.label : bucket === GLOBAL_BUCKET ? "全局" : bucket,
      state: stateName,
      failures,
      consecutiveOpens,
      openedAt,
      retryAfterMs,
      reason: typeof s.reason === "string" ? s.reason : "",
    }
  })
}

/** WS 传输模式 + WS-only 预分流开关（照抄 openclaw.mjs / loader.mjs 语义） */
function transportStatus(dir) {
  const cfg = readJson(join(dir, "openclaw.json")) ?? {}
  const fileMode = String(cfg.mode ?? "").trim().toLowerCase()
  const envMode = String(process.env.MARVIS_WS_MODE ?? "").trim().toLowerCase()
  const raw = envMode || fileMode
  const normalized = raw === "remote" ? "relay" : ["relay", "off"].includes(raw) ? raw : "auto"
  const preskipOn = String(process.env.MARVIS_WS_ONLY_PRESKIP ?? "1").trim() !== "0"
  const autoWsOn = String(process.env.MARVIS_AUTO_WS_MODELS ?? "").trim() !== "0"
  return {
    mode: normalized, // relay | off | auto
    fileMode,
    envMode,
    override: Boolean(envMode && fileMode && envMode !== fileMode),
    relayUrl: String(cfg.relayUrl ?? process.env.MARVIS_WS_URL ?? "ws://127.0.0.1:10123/"),
    wsOnlyPreskip: preskipOn && autoWsOn,
    wsOnlyPreskipEnv: String(process.env.MARVIS_WS_ONLY_PRESKIP ?? "1"),
    autoWsModels: autoWsOn,
    wsOnlySlots: WS_ONLY_SLOTS,
  }
}

/** 节奏闸参数（默认值跟 pacing.mjs 走：若 marvis 源码可解析则直接调它的 pacingScope()，
 *  否则用 0.9.26 起的默认 global；只读 env，不读进程单例的实时时间轴） */
function pacingParams() {
  const minMs = numEnv("MARVIS_MIN_REQUEST_INTERVAL_MS", 800)
  const jitterMs = numEnv("MARVIS_REQUEST_JITTER_MS", 400)
  const idleMs = numEnv("MARVIS_PACING_IDLE_MS", minMs * 2)
  const scope = String(process.env.MARVIS_PACING_SCOPE ?? "").trim().toLowerCase() === "account" ? "account" : "global"
  return { minMs, jitterMs, idleMs, scope }
}

/** 最近-rank 百分位：升序后取第 ceil(q*n) 个（1-based） */
function percentile(sortedAsc, q) {
  const n = sortedAsc.length
  if (n === 0) return null
  const idx = Math.max(0, Math.min(n - 1, Math.ceil(q * n) - 1))
  return sortedAsc[idx]
}

/** 读 timing.jsonl 最近 limit 条可解析记录，统计 p50/p95/错误分布 */
function timingStats(dir, limit) {
  const file = join(dir, "timing.jsonl")
  const empty = {
    sampled: 0, p50_total_ms: null, p95_total_ms: null, p50_ttfb_ms: null, p95_ttfb_ms: null,
    errors: 0, errorRate: 0, byType: {}, byStatus: {}, window: { first: null, last: null },
  }
  if (!existsSync(file)) return empty
  let lines = []
  try {
    lines = readFileSync(file, "utf8").split("\n")
  } catch {
    return empty
  }
  const recs = []
  for (let i = lines.length - 1; i >= 0 && recs.length < limit; i -= 1) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const r = JSON.parse(line)
      if (r && typeof r === "object") recs.push(r)
    } catch {
      /* 坏行跳过 */
    }
  }
  recs.reverse() // 恢复时间正序
  const totals = recs.map((r) => Number(r.total_ms)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  const ttfbs = recs.map((r) => Number(r.ttfb_ms)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  const byType = {}
  const byStatus = {}
  let errors = 0
  for (const r of recs) {
    const status = Number(r.status) || 0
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
  }
}

/**
 * @param {{limit?:number}} args
 * @param {{abort?:AbortSignal}} ctx 零网络，abort 仅用于提前退出（本工具不做网络等待）
 * @param {object} options nativeDir 等
 */
export async function executeRisk(args = {}, ctx = {}, options = {}) {
  if (ctx.abort?.aborted) {
    throw Object.assign(new Error("已取消"), { status: 400 })
  }
  const limit = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(200, Math.trunc(Number(args.limit)))) : 50
  const dir = stableDir(options)
  const nowMs = Date.now()
  const buckets = breakerBuckets(readBreakerState(dir), nowMs)
  const open = buckets.filter((b) => b.state === "open")
  return {
    source: "local-files",
    network: false,
    dir,
    breaker: {
      cooldownBaseMs: intEnv("MARVIS_RISK_COOLDOWN_MS", DEFAULT_COOLDOWN_MS, { allowZero: true }),
      threshold: intEnv("MARVIS_RISK_THRESHOLD", 5),
      scope: String(process.env.MARVIS_RISK_SCOPE ?? "").trim().toLowerCase() === "global" ? "global" : "account",
      anyOpen: open.length > 0,
      openBuckets: open.length,
      buckets,
    },
    transport: transportStatus(dir),
    pacing: pacingParams(),
    timing: timingStats(dir, limit),
  }
}