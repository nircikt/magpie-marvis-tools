// envelope.mjs —— 上游业务信封判据（probe / wallet 共用，第十二轮抽出）
//
// R12-T3：旧 probe 的 bizCodeOf 用 String(code).trim() 归一 —— `code:[0]` → "0"、
//   `code:["200"]` → "200" 会被当成成功码，坏形状业务信封冒充成功（与 provider
//   第十轮 R10-E 修的 Number([])=0 同族，只是换成 String 形态）。现在只认有限
//   number 或纯十进制数字串；其余形状一律返回 BAD_SHAPE（非 null = 业务失败），
//   绝不冒充成功。code 缺失（undefined/null）仍返回 null（= 没有业务码，按形状判）。
//
// R12-T1/T2：SSE 帧里回显的 model 字段不能当成功证据 —— 必须先判业务拒绝帧
//   （非成功 code，或 error 信封），再取 model。provider loader 的 R11-A8
//   （error 信封不受 numericSuccess 豁免）是同一条纪律。

/** 成功码集合（信封 code 的 0/"0"/200/"200"；其余非零 = 业务失败） */
export const SUCCESS_CODES = new Set(["0", "200"])

/** 坏形状业务码的哨兵：非 null → 调用方按业务失败处理，且不得当成功。 */
export const BAD_SHAPE = "bad_shape"

/**
 * 归一业务码：
 *   · code / error_code 缺失（undefined/null）→ null（没有业务码）
 *   · 有限 number 或纯十进制串 → 归一十进制字符串；命中成功集合 → null，否则返回该码
 *   · 其余形状（数组/对象/布尔/进制/指数/空白）→ BAD_SHAPE
 * @param {any} j 已解析的响应体
 * @returns {string | null}
 */
export function bizCodeOf(j) {
  if (!j || typeof j !== "object") return null
  const c = j.code ?? j.error_code
  if (c === undefined || c === null) return null
  let s = null
  if (typeof c === "number") {
    s = Number.isFinite(c) ? String(c) : null
  } else if (typeof c === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(c.trim())) {
    const n = Number(c.trim())
    s = Number.isFinite(n) ? String(n) : null
  }
  if (s === null) return BAD_SHAPE
  return SUCCESS_CODES.has(s) ? null : s
}

/**
 * error 信封判据（无顶层 code 也要认）：
 *   · error 是非空字符串 → true
 *   · error 是对象且带 message/code/type/msg 之一 → true
 *   · error 为 null/空对象/空串 → false（正常完成体常见 error:null）
 * @param {any} j
 * @returns {boolean}
 */
export function hasErrorEnvelope(j) {
  if (!j || typeof j !== "object") return false
  const e = j.error
  if (typeof e === "string") return e.trim().length > 0
  if (e && typeof e === "object" && !Array.isArray(e)) {
    return (e.message ?? e.code ?? e.type ?? e.msg) !== undefined
  }
  return false
}

/**
 * 严格有限数（与 wallet/usage 的 finite 同口径）：只认有限 number 或纯十进制串。
 * Number(null)=0 / Number(true)=1 / Number([])=0 / Number("  ")=0 都会骗过
 * Number.isFinite，伪造出 0 毫秒样本或 0 秒 retryAfter。
 * @param {any} v
 * @returns {number | null}
 */
export function finiteNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}