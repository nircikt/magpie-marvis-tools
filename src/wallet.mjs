// wallet.mjs —— marvis_quota：查各账号令牌钱包（只读上游，不写任何配置）
//
// 端点与参数**照抄** magpie-marvis/src/hooks/usage.mjs 的钱包路：
//   POST {BASE}/v3/marvis_get_wallet，body "{}"，
//   headers = businessHeaders(acct, {query:"{}", method:"POST"})，
//   响应 JSON.parse(text).data → {total_tokens, used_tokens, frozen_tokens, avail_tokens}。
// 签名 / 直连 fetch / BASE 全部只读复用 magpie-marvis 的实现（见 marvis-src.mjs），
// 保证与卡片额度同源同口径。
//
// ⚠ 令牌不进返回值、不进日志；对外只给 {displayName, avail, total, frozen}。
// ⚠ ctx.abort（宿主 55s AbortSignal）必须透传：与每账号 15s 超时合并。
// ⚠ 0.1.1：总预算 45s（< 宿主 55s）。N 账号串行 N×15s 可能超预算——超出即返回
//   已采集部分 + {timedOut:true, pending:[...]}，不再让 agent 误读成「账号都坏了」。
//   错误项带 code（http_401 / net_* / aborted / timeout / no_data / error），可区分重登/抖动/取消。
// ⚠ 0.1.2：每账号超时按**剩余总预算**钳制（min(15s, 45s-elapsed)），且计时从惰性
//   import 之前起算——否则 elapsed=44.9s 时新账号仍拿满 15s，最坏 60s 击穿宿主 55s。

import { marvisModule } from "./marvis-src.mjs"
import { readMarvisAccounts, filterAccounts } from "./accounts.mjs"

const finite = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 总预算：45s，留 10s 余量给宿主 55s 硬限 */
const TOTAL_BUDGET_MS = 45_000
const PER_ACCOUNT_MS = 15_000

/** 合并宿主取消信号与本地超时（Node 24 / Bun 都有 AbortSignal.any） */
function mergeSignal(abort, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs)
  if (abort && typeof AbortSignal.any === "function") return AbortSignal.any([abort, deadline])
  return abort ?? deadline
}

/** 错误分类码：让 agent 区分「要重登」与「网络抖动」与「取消/预算」 */
function errorCode(err, status) {
  if (Number.isFinite(status) && status >= 400) return `http_${status}`
  const name = String(err?.name ?? "")
  const msg = String(err?.message ?? err ?? "")
  // Node/Bun 的 AbortSignal.timeout 抛 TimeoutError（文案含 timeout），与宿主取消区分。
  // 注意别把网络码 ETIMEDOUT 误吞成 timeout：只认 TimeoutError / "timed out" 短语。
  if (name === "TimeoutError" || /\btimed out\b|operation was aborted due to timeout/i.test(msg)) return "timeout"
  if (name === "AbortError" || /abort/i.test(msg)) return "aborted"
  const m = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i.exec(msg)
  if (m) return `net_${m[0].toLowerCase().replace(/\s+/g, "_")}`
  return "error"
}

/**
 * @param {{account?:string}} args
 * @param {{abort?:AbortSignal, directory?:string}} ctx
 * @param {object} options 合并后的插件选项（marvisDir 等）
 */
export async function executeQuota(args = {}, ctx = {}, options = {}) {
  const { file, list } = readMarvisAccounts(ctx.directory)
  if (list.length === 0) {
    throw Object.assign(
      new Error(`没有找到可用的 marvis 账号：${file}。先在 magpie 里登录一个 Marvis 账号。`),
      { status: 400 },
    )
  }
  const picked = filterAccounts(list, args.account)
  if (picked.length === 0) {
    throw Object.assign(new Error(`没有匹配「${args.account}」的 marvis 账号。`), { status: 400 })
  }

  // 0.1.2：预算计时从惰性 import 之前起算（native SDK 加载也吃宿主 55s）
  const startedAt = Date.now()
  // 惰性复用 marvis 的钱包签名 / 直连 fetch / BASE（与 usage.mjs 同一份实现）
  const { businessHeaders } = await marvisModule("src/marvis/protocol.mjs", options, ["businessHeaders"])
  const { directFetch } = await marvisModule("src/marvis/directnet.mjs", options, ["directFetch"])
  const { BASE } = await marvisModule("src/context.mjs", options, ["BASE"])
  const WALLET_URL = `${BASE}/v3/marvis_get_wallet`

  const accounts = []
  const pending = []
  let timedOut = false
  for (const { displayName, acct } of picked) {
    // 总预算耗尽：剩下的账号不再发请求，记入 pending（部分结果语义）
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt)
    if (remaining <= 0) {
      timedOut = true
      pending.push(displayName)
      continue
    }
    if (ctx.abort?.aborted) {
      timedOut = true
      pending.push(displayName)
      continue
    }
    const body = "{}"
    // 0.1.2：剩余预算不足一个完整账号窗口时，超时只能算「预算不足、未测」，
    //   不能记成账号自身 timeout（否则 agent 会建议重登/换号）。
    const budgetClamped = remaining < PER_ACCOUNT_MS
    try {
      const res = await directFetch(WALLET_URL, {
        method: "POST",
        headers: businessHeaders(acct, { query: body, method: "POST" }),
        body,
        // 0.1.2：按剩余预算钳制，绝不让最后一个账号把总时长顶过 45s
        signal: mergeSignal(ctx.abort, Math.min(PER_ACCOUNT_MS, remaining)),
      })
      const text = await res.text()
      if (!res.ok) {
        accounts.push({ displayName, error: `HTTP ${res.status}`, code: `http_${res.status}`, avail: null, total: null, frozen: null })
        continue
      }
      const data = JSON.parse(text)?.data
      if (!data) {
        accounts.push({ displayName, error: "返回体没有 data", code: "no_data", avail: null, total: null, frozen: null })
        continue
      }
      const total = finite(data.total_tokens) ?? 0
      const used = finite(data.used_tokens) ?? 0
      const avail = finite(data.avail_tokens) ?? Math.max(0, total - used)
      const frozen = finite(data.frozen_tokens) ?? 0
      accounts.push({ displayName, avail, total, frozen })
    } catch (err) {
      const code = errorCode(err)
      // 预算钳制导致的超时 / 宿主取消：账号没拿到公平探测窗口，进 pending。
      if (
        (budgetClamped && code === "timeout") ||
        (ctx.abort?.aborted && (code === "timeout" || code === "aborted"))
      ) {
        timedOut = true
        pending.push(displayName)
        continue
      }
      // 单账号失败不拖死整次查询；错误文案不含令牌
      accounts.push({
        displayName,
        error: String(err?.message ?? err).slice(0, 200),
        code,
        avail: null,
        total: null,
        frozen: null,
      })
    }
  }
  return {
    source: "marvis_get_wallet",
    count: accounts.length,
    accounts,
    ...(timedOut ? { timedOut: true, pending } : {}),
  }
}