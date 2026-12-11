// wallet.mjs —— marvis_quota：查各账号令牌钱包（只读上游，不写任何配置）
//
// 端点与参数**照抄** magpie-marvis/src/hooks/usage.mjs 的钱包路：
//   POST {BASE}/v3/marvis_get_wallet，body "{}"，
//   headers = businessHeaders(acct, {query:"{}", method:"POST"})，
//   响应 JSON.parse(text).data → {total_tokens, used_tokens, frozen_tokens, avail_tokens}。
// 签名 / 直连 fetch / BASE 全部只读复用 magpie-marvis 的实现（见 marvis-src.mjs），
// 保证与卡片额度同源同口径。
//
// ⚠ 令牌不进返回值、不进日志；对外只给 {displayName, avail, total, frozen, used}（R9-B5 补 used）。
// ⚠ ctx.abort（宿主 55s AbortSignal）必须透传：与每账号 15s 超时合并。
// ⚠ 0.1.1：总预算 45s（< 宿主 55s）。N 账号串行 N×15s 可能超预算——超出即返回
//   已采集部分 + {timedOut:true, pending:[...]}，不再让 agent 误读成「账号都坏了」。
//   错误项带 code（http_401 / net_* / aborted / timeout / no_data / error），可区分重登/抖动/取消。
// ⚠ 0.1.2：每账号超时按**剩余总预算**钳制（min(15s, 45s-elapsed)），且计时从惰性
//   import 之前起算——否则 elapsed=44.9s 时新账号仍拿满 15s，最坏 60s 击穿宿主 55s。

import { marvisModule } from "./marvis-src.mjs"
import { readMarvisAccounts, filterAccounts } from "./accounts.mjs"
import { mergeSignal, awaitSignal } from "./signal.mjs"
import { errorCode, sanitizeProbeError } from "./errors.mjs"
import { bizCodeOf, hasErrorEnvelope } from "./envelope.mjs"

// R7-T1（第七轮）：缺失 ≠ 0。R8-B1（第八轮）收紧：Number([])=0、Number([5])=5、
//   Number("0x10")=16、Number("1e3")=1000 也会骗过 Number.isFinite —— 只认 number 类型
//   或普通十进制数字串（上游实测回 "10000000" 这类字符串）；数组/对象/布尔/进制/指数/
//   纯空白一律 undefined，绝不伪造。与 provider usage.mjs 同口径（第八轮同步）。
const finite = (v) => {
  // R9-A3（第九轮，镜像 provider usage.mjs）：token 计数不可能为负——负值是漂移形状
  //   而非合法上报，拒成 undefined（缺失≠0，也不参与 avail 推算）。
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined
  if (typeof v === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim())
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  return undefined
}

/** 总预算：45s，留 10s 余量给宿主 55s 硬限 */
const TOTAL_BUDGET_MS = 45_000
const PER_ACCOUNT_MS = 15_000

/**
 * @param {{account?:string}} args
 * @param {{abort?:AbortSignal, directory?:string}} ctx
 * @param {object} options 合并后的插件选项（marvisDir 等）
 */
export async function executeQuota(args = {}, ctx = {}, options = {}) {
  // 0.1.3：入口预检——已取消就零文件读零签名直接退出（与 risk/probe 同口径）
  if (ctx.abort?.aborted) {
    throw Object.assign(new Error("已取消"), { status: 400, code: "cancelled" })
  }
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
  if (args.account !== undefined && typeof args.account !== "string") {
    throw Object.assign(new Error("args.account 必须是字符串账号名（可省略）。"), { status: 400 })
  }

  const startedAt = Date.now()
  // 惰性复用 marvis 的钱包签名 / 直连 fetch / BASE（与 usage.mjs 同一份实现）
  const { businessHeaders } = await marvisModule("src/marvis/protocol.mjs", options, ["businessHeaders"])
  const { directFetch } = await marvisModule("src/marvis/directnet.mjs", options, ["directFetch"])
  const { BASE } = await marvisModule("src/context.mjs", options, ["BASE"])
  const WALLET_URL = `${BASE}/v3/marvis_get_wallet`

  const accounts = []
  const pending = []
  let cancelled = false
  let budgetExhausted = false
  for (const { displayName, acct } of picked) {
    // 总预算耗尽：剩下的账号不再发请求，记入 pending（部分结果语义）
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt)
    if (remaining <= 0) {
      budgetExhausted = true
      pending.push(displayName)
      continue
    }
    if (ctx.abort?.aborted) {
      cancelled = true
      pending.push(displayName)
      continue
    }
    const body = "{}"
    const budgetClamped = remaining < PER_ACCOUNT_MS
    const acctSignal = mergeSignal(ctx.abort, Math.min(PER_ACCOUNT_MS, remaining))
    try {
      const res = await directFetch(WALLET_URL, {
        method: "POST",
        headers: businessHeaders(acct, { query: body, method: "POST" }),
        body,
        signal: acctSignal,
      })
      // R13-T6：读 body 期间宿主取消 —— 旧版直接 await res.text() 后照常解析成功，
      //   把一次已被取消的查询报成成功行（数据可能来自半截响应）。用 awaitSignal
      //   让取消立即中断，并在解析前再确认一次取消状态。
      //   边界（与既有 M4 契约对齐）：取消发生在**响应已完整返回之后**（进入本行前
      //   信号已 aborted）时，body 是完整响应，照常计入部分结果；只有取消**打断**
      //   了 body 读取才判 cancelled，避免把半截响应当成功。
      const abortedBeforeRead = acctSignal?.aborted === true
      const text = await awaitSignal(res.text(), abortedBeforeRead ? null : acctSignal)
      if (!abortedBeforeRead) acctSignal?.throwIfAborted?.()
      if (!res.ok) {
        accounts.push({ displayName, error: `HTTP ${res.status}`, code: `http_${res.status}`, avail: null, total: null, frozen: null })
        continue
      }
      const parsed = JSON.parse(text)
      const biz = bizCodeOf(parsed)
      if (biz !== null) {
        accounts.push({ displayName, error: sanitizeProbeError(text), code: `http_200_biz_${biz}`, avail: null, total: null, frozen: null })
        continue
      }
      if (hasErrorEnvelope(parsed)) {
        accounts.push({ displayName, error: sanitizeProbeError(text), code: "http_200_error_envelope", avail: null, total: null, frozen: null })
        continue
      }
      const data = parsed?.data
      if (!data) {
        accounts.push({ displayName, error: "返回体没有 data", code: "no_data", avail: null, total: null, frozen: null })
        continue
      }
      const total = finite(data.total_tokens)
      const used = finite(data.used_tokens)
      const frozen = finite(data.frozen_tokens)
      const reportedAvail = finite(data.avail_tokens)
      let avail = reportedAvail ?? (total != null && used != null ? Math.max(0, total - used) : null)
      let availSource = reportedAvail != null ? "reported" : avail != null ? "derived" : null
      let assumption = null
      if (
        frozen != null && frozen > 0 && total != null && used != null &&
        (reportedAvail == null || reportedAvail === Math.max(0, total - used))
      ) {
        const base = reportedAvail ?? Math.max(0, total - used)
        avail = Math.max(0, base - frozen)
        availSource = "derived_minus_frozen"
        assumption = reportedAvail != null
          ? `upstream avail_tokens=${reportedAvail} equals total-used and frozen_tokens=${frozen}; ` +
            "reported avail appears to exclude frozen, so it was deducted conservatively."
          : `upstream did not report avail_tokens; derived total-used=${Math.max(0, total - used)} and frozen_tokens=${frozen}; ` +
            "derived avail appears to exclude frozen, so it was deducted conservatively."
      }
      if (total == null && used == null && avail == null && frozen == null) {
        accounts.push({ displayName, error: "返回体没有可用钱包字段", code: "no_data", avail: null, total: null, frozen: null })
        continue
      }
      const row = {
        displayName,
        avail,
        total: total ?? null,
        frozen: frozen ?? null,
        used: used ?? null,
        ...(availSource ? { availSource } : {}),
        ...(assumption ? { assumption } : {}),
      }
      accounts.push(row)
    } catch (err) {
      // R13-T7：directFetch 的 AbortError 恒 name:"AbortError"，无视 signal.reason ——
      //   本地 deadline 到期（reason=TimeoutError）会被误报成 aborted（用户取消）。
      //   与 probeFailureCode 同口径：先认 TimeoutError，再认宿主取消，最后走 errorCode。
      const reasonName = String(acctSignal?.reason?.name ?? err?.reason?.name ?? "")
      const code =
        err?.name === "TimeoutError" || reasonName === "TimeoutError"
          ? "timeout"
          : ctx.abort?.aborted
            ? "aborted"
            : errorCode(err)
      // 预算钳制导致的超时 / 宿主取消：账号没拿到公平探测窗口，进 pending。
      if (budgetClamped && code === "timeout") {
        budgetExhausted = true
        pending.push(displayName)
        continue
      }
      if (ctx.abort?.aborted && (code === "timeout" || code === "aborted")) {
        cancelled = true
        pending.push(displayName)
        continue
      }
      accounts.push({
        displayName,
        error: sanitizeProbeError(err?.message ?? err),
        code,
        avail: null,
        total: null,
        frozen: null,
      })
    }
  }
  const timedOut = cancelled || budgetExhausted
  return {
    source: "marvis_get_wallet",
    count: accounts.length,
    accounts,
    ...(timedOut ? { timedOut: true, pending } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    ...(budgetExhausted ? { budgetExhausted: true } : {}),
  }
}
