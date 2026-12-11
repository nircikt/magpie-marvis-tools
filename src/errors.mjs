// errors.mjs —— 错误分类码（wallet / probe 共用口径）
//
// 让 agent 区分「要重登」（http_401）与「网络抖动」（net_*）与「取消/预算」（aborted/timeout）。
// 0.1.3（第四轮审计 B3）：probe 旧版错误全是裸字符串无 code，与 quota 口径不一致；
//   抽到共享模块，两工具同一判据。

/** 错误分类码：http_<status> / timeout / aborted / net_<errno> / error */
export function errorCode(err, status) {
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