// accounts.mjs —— 从 plugin-auth.json 只读取出 marvis 账号
//
// 0.1.3（第五轮 B1）：宿主 execute 的 ctx.directory 是**会话工作目录**（二进制实证
//   runTool ctx.directory=process.cwd()），不是 magpie 配置目录。解析序：directory 下
//   有 plugin-auth.json 才直接用（测试注入/显式覆盖），否则回退 magpieConfigDir()。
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
import { homedir } from "node:os"

/** magpie 配置目录：MAGPIE_CONFIG > XDG_CONFIG_HOME/magpie > ~/.config/magpie
 *  （主口径与 provider scripts/probe-served-model.mjs 的 configDir 一致，另认 XDG）。 */
export function magpieConfigDir() {
  const explicit = String(process.env.MAGPIE_CONFIG ?? "").trim()
  if (explicit) return explicit
  const xdg = String(process.env.XDG_CONFIG_HOME ?? "").trim()
  if (xdg) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

/** 解析真正含 plugin-auth.json 的配置目录（第五轮 B1）：
 *  directory（ctx.directory=会话工作目录）下有 plugin-auth.json 就用它
 *  （保留测试注入/显式覆盖），否则回退 magpieConfigDir()——生产语义下
 *  工作目录里没有凭据文件，旧版直接当配置目录读 → 恒「没找到账号」。 */
function resolveAuthDir(directory) {
  const dir = String(directory ?? "").trim()
  if (dir && existsSync(join(dir, "plugin-auth.json"))) return dir
  return magpieConfigDir()
}

/** 脱敏标签：首 4 + 尾 4（与 breaker.mjs accountLabelOf 同口径），不落 openid 明文 */
export function maskId(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return "未指定账号"
  return s.length <= 10 ? s : `${s.slice(0, 4)}…${s.slice(-4)}`
}

/**
 * R12-T6：标识符/文本字段只认**字符串**（或有限数字，兼容上游把 loginType/guid 存成数字）。
 * 旧版 String(v ?? "") 把 {} → "[object Object]"、true → "true"、[1,2] → "1,2" 全当真值：
 * 坏 openid 会让坏槽通过「有 openid」门，坏 guid/loginType 会进签名与 TTL 判定。
 * 与 provider refresh.mjs 第十轮 B-3（access_token 只认字符串）同一条纪律。
 */
function textOf(v) {
  if (typeof v === "string") return v.trim()
  if (typeof v === "number" && Number.isFinite(v)) return String(v)
  return ""
}

/**
 * R12-T6：令牌字段**只认非空字符串**——数字/对象/布尔/数组都不是合法令牌。
 * 旧版 String(v.key || v.access || "") 会把 {} 变成 "[object Object]" 拿去签名，
 * 表现为「钱包全部 401」而非「凭据形状坏、需重登」。
 */
function tokenOf(v) {
  return typeof v === "string" ? v.trim() : ""
}

/**
 * 读出本机所有 marvis 账号（只读，不写回）。
 * @param {string} directory ctx.directory（会话工作目录；其下有 plugin-auth.json 时直接用，否则回退 magpieConfigDir()）
 * @returns {{file:string, list:Array<{key:string, displayName:string, label:string, credShape:string, hasRefresh:boolean, acct:{openid:string,accessToken:string,guid:string,loginType:string}}>}}
 */
export function readMarvisAccounts(directory) {
  const dir = resolveAuthDir(directory)
  const file = join(dir, "plugin-auth.json")
  if (!existsSync(file)) return { file, list: [] }
  let json = null
  try {
    json = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return { file, list: [] }
  }
  const list = []
  for (const [key, v] of Object.entries(json ?? {})) {
    // R11-D11：裸 "marvis" 键也认（magpie 重写 auth 后可能落裸键；bench / probe-served-model 同款）
    if (!(key === "marvis" || key.startsWith("marvis#")) || !v || typeof v !== "object") continue
    const meta = v.metadata ?? {}
    const openid = textOf(meta.openid)
    // key 优先（0.1.1）：现行令牌在顶层 key；老账号只有 access 时兼容回退。
    // R12-T6：只认非空字符串令牌（对象/布尔/数组不得字符串化后拿去签名）。
    const accessToken = tokenOf(v.key) || tokenOf(v.access)
    if (!accessToken || !openid) continue // 没有可用凭据的槽位跳过
    const displayName = textOf(v.accountId) || textOf(meta.nickname) || maskId(openid)
    list.push({
      key,
      displayName,
      label: maskId(openid),
      // 形状诊断（不含令牌）：credShape 是记录的 type 字段，hasRefresh 标明能否续期
      credShape: textOf(v.type) || "unknown",
      hasRefresh: Boolean(tokenOf(v.refresh)),
      acct: {
        openid,
        accessToken,
        guid: textOf(meta.guid),
        loginType: textOf(meta.loginType) || "1",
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
  const dir = resolveAuthDir(directory)
  const file = join(dir, "plugin-auth.json")
  if (!existsSync(file)) return { file, list: [] }
  let json = null
  try {
    json = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return { file, list: [] }
  }
  const list = []
  for (const [key, v] of Object.entries(json ?? {})) {
    // R11-D11：裸 "marvis" 键也认（magpie 重写 auth 后可能落裸键；bench / probe-served-model 同款）
    if (!(key === "marvis" || key.startsWith("marvis#")) || !v || typeof v !== "object") continue
    const meta = v.metadata ?? {}
    const openid = textOf(meta.openid)
    // 第五轮 B9：openid 空时回退 key 区分坏槽；R9-B4：回退必须走 maskId(key 去前缀)，
    // 不落 openid 明文（key 形如 marvis#<openid>，直接回退 key 会暴露完整 openid）。
    const displayName = textOf(v.accountId) || textOf(meta.nickname) || maskId(openid || key.replace(/^marvis#/, ""))
    // R9-B3：严格 finite（与 wallet/usage 同口径）——只认有限 number 或普通十进制串；
    //   数组/布尔/进制/指数/空白一律视为未知（null），不误报「已过期」。
    //   expires 是毫秒时间戳，合法大正整数原样保留；<1e11 当秒 epoch（老记录容错）。
    const rawExpires = v.expires
    let expires = null
    if (typeof rawExpires === "number") {
      expires = Number.isFinite(rawExpires) ? rawExpires : null
    } else if (typeof rawExpires === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(rawExpires.trim())) {
      const n = Number(rawExpires.trim())
      expires = Number.isFinite(n) ? n : null
    }
    const expiresMs = expires != null && expires > 0 ? (expires < 1e11 ? expires * 1000 : expires) : null
    list.push({
      key,
      displayName,
      label: maskId(openid),
      credShape: textOf(v.type) || "unknown",
      // R12-T6：hasKey/hasAccess/hasRefresh/usable 只认非空字符串令牌与非空字符串 openid，
      //   旧版 String({}) ="[object Object]" 会把坏凭据标成可用。
      hasKey: Boolean(tokenOf(v.key)),
      hasAccess: Boolean(tokenOf(v.access)),
      hasRefresh: Boolean(tokenOf(v.refresh)),
      expires: expiresMs,
      expiresInSec: expiresMs ? Math.round((expiresMs - Date.now()) / 1000) : null,
      lapsed: Boolean(v.lapsed),
      openidPresent: Boolean(openid),
      usable: Boolean((tokenOf(v.key) || tokenOf(v.access)) && openid),
    })
  }
  return { file, list }
}