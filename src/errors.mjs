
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

export function isKnownModelId(token) {
  const t = String(token ?? "")
  if (!t || t.length > 40) return false
  const parts = t.split("-")
  if (parts.length < 2) return false
  if (!MODEL_FAMILY.test(parts[0])) return false
  return parts.slice(1).every((seg, i) =>
    isVersionPart(seg, i + 1, parts) || MODEL_QUALIFIERS.has(seg.toLowerCase()))
}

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
