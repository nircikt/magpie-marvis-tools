// accounts.mjs —— 从 ctx.directory 的 plugin-auth.json 只读取出 marvis 账号
//
// 形状与 magpie-marvis 0.9.28+ 的落库契约一致（BUG #142 实测定案）：
//   键以 "marvis#" 开头；最终形状 {type:"oauth", key, refresh, metadata}；
//   老账号（0.9.26 及以前）是 {access, refresh?, metadata}，兼容读取。
//   v.accountId 是显示名，v.metadata 里有 openid / guid / loginType / nickname。
//
// ⚠ 读序必须 **key 优先**（`v.key ?? v.access`）：新旧字段并存时旧 access 可能是
//   过期残留，key 才是刷新后的现行令牌。0.1.0 写反成 access 优先，会静默拿旧 token
//   去签名，表现为「钱包全部 401」而非「账号需重登」。
// ⚠ 令牌（access / key）只在内部用于签名，**绝不进返回值、绝不进日志**。
//   对外只给 displayName、脱敏标签与形状诊断（credShape / hasRefresh）。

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
 * @returns {{file:string, list:Array<{key:string, displayName:string, label:string, credShape:string, hasRefresh:boolean, acct:{openid:string,accessToken:string,guid:string,loginType:string}}>}}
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
    // key 优先（0.1.1）：现行令牌在顶层 key；老账号只有 access 时兼容回退。
    const accessToken = String(v.key || v.access || "")
    if (!accessToken || !openid) continue // 没有可用凭据的槽位跳过
    const displayName = String(v.accountId || meta.nickname || "").trim() || maskId(openid)
    list.push({
      key,
      displayName,
      label: maskId(openid),
      // 形状诊断（不含令牌）：credShape 是记录的 type 字段，hasRefresh 标明能否续期
      credShape: String(v.type ?? "unknown"),
      hasRefresh: Boolean(String(v.refresh ?? "").trim()),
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

/**
 * 0.1.3（D1）：读出**全部** marvis# 记录（包括缺凭据/缺 openid 的坏槽），只给形状诊断，
 * 绝不含令牌本体。服务于「登录态自检」：credShape / hasRefresh / 是否可续期形状 /
 * 到期时间 / lapsed 标记。expires 归一：<1e11 当秒 epoch（老记录容错），否则毫秒。
 */
export function readMarvisRecords(directory) {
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
    const displayName = String(v.accountId || meta.nickname || "").trim() || maskId(openid) || key
    const expires = Number(v.expires)
    const expiresMs =
      Number.isFinite(expires) && expires > 0
        ? expires < 1e11
          ? expires * 1000
          : expires
        : null
    list.push({
      key,
      displayName,
      label: maskId(openid),
      credShape: String(v.type ?? "unknown"),
      hasKey: Boolean(String(v.key ?? "").trim()),
      hasAccess: Boolean(String(v.access ?? "").trim()),
      hasRefresh: Boolean(String(v.refresh ?? "").trim()),
      expires: expiresMs,
      expiresInSec: expiresMs ? Math.round((expiresMs - Date.now()) / 1000) : null,
      lapsed: Boolean(v.lapsed),
      openidPresent: Boolean(openid),
      usable: Boolean((String(v.key ?? "").trim() || String(v.access ?? "").trim()) && openid),
    })
  }
  return { file, list }
}