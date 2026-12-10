// accounts.mjs —— 从 ctx.directory 的 plugin-auth.json 只读取出 marvis 账号
//
// 形状与 magpie-marvis/scripts/probe-served-model.mjs 的 accounts() 一致：
//   键以 "marvis#" 开头；v.accountId 是显示名，v.access（或 v.key）是令牌，
//   v.metadata 里有 openid / guid / loginType / nickname。
//
// ⚠ 令牌（access / key）只在内部用于签名，**绝不进返回值、绝不进日志**。
//   对外只给 displayName 与脱敏标签。

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** 脱敏标签：首 4 + 尾 4（与 breaker.mjs accountLabelOf 同口径），不落 openid 明文 */
export function maskId(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return "未指定账号"
  return s.length <= 10 ? s : `${s.slice(0, 4)}…${s.slice(-4)}`
}

/**
 * 读出本机所有 marvis 账号（只读，不写回）。
 * @param {string} directory ctx.directory（magpie 配置目录，含 plugin-auth.json）
 * @returns {{file:string, list:Array<{key:string, displayName:string, label:string, acct:{openid:string,accessToken:string,guid:string,loginType:string}}>}}
 */
export function readMarvisAccounts(directory) {
  const dir = String(directory ?? "").trim()
  const file = dir ? join(dir, "plugin-auth.json") : "plugin-auth.json"
  if (!dir || !existsSync(file)) return { file, list: [] }
  let json = null
  try {
    json = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return { file, list: [] }
  }
  const list = []
  for (const [key, v] of Object.entries(json ?? {})) {
    if (!key.startsWith("marvis#") || !v || typeof v !== "object") continue
    const meta = v.metadata ?? {}
    const openid = String(meta.openid ?? "")
    const accessToken = String(v.access ?? v.key ?? "")
    if (!accessToken || !openid) continue // 没有可用凭据的槽位跳过
    const displayName = String(v.accountId || meta.nickname || "").trim() || maskId(openid)
    list.push({
      key,
      displayName,
      label: maskId(openid),
      acct: {
        openid,
        accessToken,
        guid: String(meta.guid ?? ""),
        loginType: String(meta.loginType ?? "1"),
      },
    })
  }
  return { file, list }
}

/** 按 displayName / openid 片段 / 脱敏标签筛一个账号；空过滤返回全部 */
export function filterAccounts(list, needle) {
  const q = String(needle ?? "").trim().toLowerCase()
  if (!q) return list
  return list.filter(
    (a) =>
      a.displayName.toLowerCase().includes(q) ||
      a.label.toLowerCase().includes(q) ||
      a.acct.openid.toLowerCase().includes(q),
  )
}