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

// 敏感串脱敏共享闭环（0.1.4 第六轮疑似①：从 probe.mjs 抽到共享模块，wallet/probe 的
// catch 路径同一份）。R11-D1/D12：以下结构白名单 + 脱敏闭环逐字镜像 provider
// scripts/probe-served-model.mjs（MODEL_FAMILY / MODEL_VERSION_SEG / isVersionPart /
// MODEL_QUALIFIERS / isKnownModelId / sanitizeProbeError），改动须两处同步
// （provider tests/audit11-scripts.test.mjs 有逐字比对门；旧前缀正则 /i 会放过
// claude-<任意长串>、误脱敏 qwen3-max-… / deepseek-v5-…，已废除）。

/** 已知模型族首段。只有「已知族 + 版本/日期/限定词」结构的长串才允许原样保留。 */
const MODEL_FAMILY = /^(?:deepseek|hy\d*|marvis|claude|gpt|o\d|gemini|qwen\d*|glm\d*|kimi|doubao|seed|llama|mistral|grok)$/i
/** 版本形状的段：v4 / v4.1 / 4.1 / 261017 / 20261017。纯 1~2 位数字不算版本。 */
const MODEL_VERSION_SEG = /^(?:v\d+(?:\.\d+){0,2}|\d{1,2}\.\d+(?:\.\d+)?|\d{4,8})$/i
/** 纯 1~2 位数字仅在「夹在两段版本/限定词之间」时接受（deepseek-v4-1-flash 的 v4 第 1 子步）。 */
function isVersionPart(seg, index, parts) {
  if (MODEL_VERSION_SEG.test(seg)) return true
  if (!/^\d{1,2}$/.test(seg)) return false
  if (index < 1 || index >= parts.length - 1) return false
  const prev = parts[index - 1]
  if (MODEL_VERSION_SEG.test(prev) || /^v\d+(?:\.\d+)*$/i.test(prev) || /^\d{1,2}$/.test(prev)) return true
  // claude-sonnet-4-…：版本数字跟在限定词后面（后面还必须再有版本段），不是任意 junk
  return (MODEL_QUALIFIERS.has(prev.toLowerCase()) || MODEL_VERSION_SEG.test(parts[0]))
    && parts.slice(index + 1).some((s) => MODEL_VERSION_SEG.test(s))
}
/** 限定词白名单（小写比对）。只能是**已知词**，不能是任意字母串。 */
const MODEL_QUALIFIERS = new Set([
  "flash", "pro", "max", "mini", "nano", "lite", "turbo", "preview", "agent", "real",
  "chat", "vision", "omni", "sonnet", "opus", "haiku", "external", "auto", "main",
  "reasoning", "thinking", "instruct", "coder", "code", "image", "base", "beta",
  "alpha", "latest", "stable", "ga", "rc", "exp", "antidowngrade", "long", "context",
  "search", "deep", "think", "plus", "air", "fast", "speed",
])

/**
 * 这个长串能不能当「已知模型 id」原样输出？
 *
 * R10：旧版只看前缀（deepseek-/hy3-/gpt-… 一律豁免），于是 `gpt-AAAA…40` 这种
 * 真实令牌只要撞上前缀就整段漏出去。现在改成结构白名单：
 *   ① 首段必须是已知模型族；② 其余每段必须是版本号/纯数字(日期·快照号)/
 *   白名单限定词；③ 总长 ≤ 40。结构外的一律脱敏。
 * 已知实测 id 全部通过：deepseek-v4-1-flash-261017(-antidowngrade)、
 * deepseek-v4-flash-ga-260731、hy3-preview-agent-real、hy4-flash-preview-261017、
 * claude-sonnet-4-6-20261017、gpt-5.4-preview-261017、marvis-image。
 */
export function isKnownModelId(token) {
  const t = String(token ?? "")
  if (!t || t.length > 40) return false
  const parts = t.split("-")
  if (parts.length < 2) return false
  if (!MODEL_FAMILY.test(parts[0])) return false
  return parts.slice(1).every((seg, i) =>
    isVersionPart(seg, i + 1, parts) || MODEL_QUALIFIERS.has(seg.toLowerCase()))
}

/** 非 200 响应体可能回显请求头/openid（某些网关会 echo）。
 *  R8-B6（第八轮）：**先打码后截断**（旧版先 slice(0,160) 会把跨边界令牌切成
 *  <20 残段漏码）；mv_/1_ 前缀串不设 20 长度门槛；JWT 整条打码（不限 alg 首）。
 *  R10：长串豁免从「前缀匹配」收紧为结构白名单（见 isKnownModelId）——
 *  `gpt-AAAA…40` 这类前缀撞车不再原样输出；ERR_ 码仍整条可读。
 *  R11-D12：长串匹配类含 `.` —— 含点模型 id（gpt-5.4-2026-01-01-preview）
 *  不再被点切断、点后段独立命中通用门而误脱敏。 */
export function sanitizeProbeError(raw) {
  return String(raw ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [已脱敏]")
    .replace(/\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,}){1,2}/g, "[已脱敏]")
    .replace(/\b(?:mv_|1_)[A-Za-z0-9._-]{4,}/g, "[已脱敏]")
    // 诊断可读性：已知模型 id（结构白名单）与 ERR_ 错误码不脱敏，其余 ≥20 长串全脱敏
    .replace(/[A-Za-z0-9._\-]{20,}/g, (m) => (
      /^ERR_[A-Z0-9_]{2,40}$/.test(m) || isKnownModelId(m) ? m : "[已脱敏]"
    ))
    .slice(0, 160)
}
