// errors.mjs —— 错误分类码（wallet / probe 共用口径）
//
// 让 agent 区分「要重登」（http_401）与「网络抖动」（net_*）与「取消/预算」（aborted/timeout）。
// 0.1.3（第四轮审计 B3）：probe 旧版错误全是裸字符串无 code，与 quota 口径不一致；
//   抽到共享模块，两工具同一判据。
// 0.1.3（第五轮 B2）：补三盲区——①原生 fetch 网络错是 TypeError("fetch failed")，
//   errno 在 err.cause.code / err.cause.message（Bun 直接挂 err.code），message 不含 errno；
//   ②directPost/directFetch 看门狗是中文文案（「TTFB 超时」「connect 超时」「空闲超时」），
//   旧英文正则漏判；③也读 err.reason（AbortSignal.timeout 的 reason 是 TimeoutError）。

/** 错误分类码：http_<status> / timeout / aborted / net_<errno> / error */
export function errorCode(err, status) {
  if (Number.isFinite(status) && status >= 400) return `http_${status}`
  const name = String(err?.name ?? "")
  const msg = String(err?.message ?? err ?? "")
  // B2a：原生 fetch 把网络错包成 TypeError("fetch failed")，真实 errno 在 cause；
  //   Bun 把 code 直接挂在 err 上。message + cause.message + err.code + cause.code 一起扫。
  const cause = err?.cause
  const causeMsg = String(cause?.message ?? "")
  const causeName = String(cause?.name ?? "")
  const codeText = `${String(err?.code ?? "")} ${String(cause?.code ?? "")}`
  // B2c：reason 也看——错误对象可能携带信号的 reason（TimeoutError=超时，不是用户取消）
  const reasonName = String(err?.reason?.name ?? "")
  // Node/Bun 的 AbortSignal.timeout 抛 TimeoutError（文案含 timeout），与宿主取消区分。
  // 中文「超时」是 directPost/directFetch 看门狗文案（TTFB/connect/空闲/流式空闲），同属本地超时。
  // 注意别把网络码 ETIMEDOUT 误吞成 timeout：英文只认 TimeoutError / "timed out" 短语。
  if (
    name === "TimeoutError" || causeName === "TimeoutError" || reasonName === "TimeoutError" ||
    /\btimed out\b|operation was aborted due to timeout/i.test(msg) ||
    /超时/.test(msg) || /超时/.test(causeMsg)
  ) return "timeout"
  if (name === "AbortError" || /abort/i.test(msg)) return "aborted"
  const m = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i.exec(`${msg} ${causeMsg} ${codeText}`)
  if (m) return `net_${m[0].toLowerCase().replace(/\s+/g, "_")}`
  return "error"
}

/** 敏感串脱敏（0.1.4 第六轮疑似①：从 probe.mjs 抽到共享模块，wallet/probe 的
 *  catch 路径同一份闭环）。上游错误体/异常消息可能回显请求头、Bearer 令牌或长
 *  openid（某些网关会 echo；Node24 JSON.parse 错误还带 ~10 字符原文片段）。
 *  R8-B6 (round 8): **mask before truncate** (the old slice(0,160) first cuts cross-boundary tokens into
 *  <20 残段漏码）；mv_/1_ 前缀串不设 20 长度门槛；JWT 整条打码（不限 alg 首）。
 *  与 provider scripts/probe-served-model.mjs 同款，改动须两处同步。 */
export function sanitizeProbeError(raw) {
  return String(raw ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [已脱敏]")
    .replace(/\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,}){1,2}/g, "[已脱敏]")
    .replace(/\b(?:mv_|1_)[A-Za-z0-9._-]{4,}/g, "[已脱敏]")
    // R10-S1: keep only the exact, already-verified model-id shapes and ERR_
    //   error codes readable. A generic `gpt-` prefix would also exempt garbage
    //   like `gpt-AAAAAAAA...`, so it is deliberately NOT in the whitelist.
    .replace(/[A-Za-z0-9_\-]{20,}/g, (m) =>
      (/^ERR_[A-Z0-9_]+$/i.test(m) ||
       /^(?:deepseek-v4-[a-z0-9]+(?:-[a-z0-9]+)*|hy3-[a-z0-9]+(?:-[a-z0-9]+)*|hy4-[a-z0-9]+(?:-[a-z0-9]+)*|marvis-[a-z0-9]+(?:-[a-z0-9]+)*|claude-[a-z0-9]+(?:-[a-z0-9]+)*|gpt-[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9]+)*)$/i.test(m)
        ? m : "[已脱敏]"))
    .slice(0, 160)
}
