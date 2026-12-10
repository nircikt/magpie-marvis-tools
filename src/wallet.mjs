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

import { marvisModule } from "./marvis-src.mjs"
import { readMarvisAccounts, filterAccounts } from "./accounts.mjs"

const finite = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 合并宿主取消信号与本地超时（Node 24 / Bun 都有 AbortSignal.any） */
function mergeSignal(abort, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs)
  if (abort && typeof AbortSignal.any === "function") return AbortSignal.any([abort, deadline])
  return abort ?? deadline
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

  // 惰性复用 marvis 的钱包签名 / 直连 fetch / BASE（与 usage.mjs 同一份实现）
  const { businessHeaders } = await marvisModule("src/marvis/protocol.mjs", options)
  const { directFetch } = await marvisModule("src/marvis/directnet.mjs", options)
  const { BASE } = await marvisModule("src/context.mjs", options)
  const WALLET_URL = `${BASE}/v3/marvis_get_wallet`

  const accounts = []
  for (const { displayName, acct } of picked) {
    const body = "{}"
    try {
      const res = await directFetch(WALLET_URL, {
        method: "POST",
        headers: businessHeaders(acct, { query: body, method: "POST" }),
        body,
        signal: mergeSignal(ctx.abort, 15_000),
      })
      const text = await res.text()
      if (!res.ok) {
        accounts.push({ displayName, error: `HTTP ${res.status}`, avail: null, total: null, frozen: null })
        continue
      }
      const data = JSON.parse(text)?.data
      if (!data) {
        accounts.push({ displayName, error: "返回体没有 data", avail: null, total: null, frozen: null })
        continue
      }
      const total = finite(data.total_tokens) ?? 0
      const used = finite(data.used_tokens) ?? 0
      const avail = finite(data.avail_tokens) ?? Math.max(0, total - used)
      const frozen = finite(data.frozen_tokens) ?? 0
      accounts.push({ displayName, avail, total, frozen })
    } catch (err) {
      // 单账号失败不拖死整次查询；错误文案不含令牌
      accounts.push({
        displayName,
        error: String(err?.message ?? err).slice(0, 200),
        avail: null,
        total: null,
        frozen: null,
      })
    }
  }
  return { source: "marvis_get_wallet", count: accounts.length, accounts }
}