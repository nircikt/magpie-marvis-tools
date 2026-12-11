// login.mjs —— marvis_login_status：零网络读各账号登录态形状（第四轮审计 D1 新工具）
//
// 只读 plugin-auth.json 的全部 marvis# 记录，给形状诊断与 BUG #142 类排障提示：
//   · type:api + refresh → 宿主不对 api 记录调度续期（实测 2h token 必掉线）
//   · 无 refresh 且 expires 临近 → 到期必重登
//   · lapsed 标记 → 陷阱 #84 粘性标记，凭据可能仍有效
//   · 缺 token/openid → 不可用
// 返回值绝不含令牌本体（只有布尔形状位与脱敏标签）。

import { readMarvisRecords } from "./accounts.mjs"

/** 两天：短于此剩余时间且无 refresh 的账号提示「快到期」 */
const EXPIRE_SOON_SEC = 48 * 3600

export async function executeLoginStatus(args = {}, ctx = {}, options = {}) {
  if (ctx.abort?.aborted) {
    throw Object.assign(new Error("已取消"), { status: 400, code: "cancelled" })
  }
  const { file, list } = readMarvisRecords(ctx.directory)
  const accounts = list.map((a) => {
    const hints = []
    if (a.credShape === "api" && a.hasRefresh) {
      hints.push("type:api + refresh：宿主不对 api 记录调度 auth.refresh，短期 token 到期必掉线（BUG #142 实测）；应保持 oauth+key 形状")
    }
    if (!a.hasRefresh && a.expiresInSec != null && a.expiresInSec > 0 && a.expiresInSec < EXPIRE_SOON_SEC) {
      hints.push(`无 refresh 且约 ${Math.ceil(a.expiresInSec / 3600)}h 后到期：到期需重登`)
    }
    if (!a.hasRefresh && a.expiresInSec != null && a.expiresInSec <= 0) {
      hints.push("无 refresh 且已过期：需重登")
    }
    if (a.lapsed) {
      hints.push("宿主已标 lapsed（粘性标记，陷阱 #84）：若凭据实际有效（钱包/对话可用），可按陷阱 #84 流程清标记")
    }
    if (!a.usable) {
      hints.push("缺令牌或缺 openid：不可用（需重登或修复凭据）")
    }
    if (a.credShape === "oauth" && a.hasRefresh && a.usable) {
      // 第五轮轻微：老账号 oauth+access 形状同样可续期，文案按实际凭据字段给 key/access
      hints.push(`可续期形状正常（oauth + ${a.hasKey ? "key" : "access"} + refresh）`)
    }
    return { ...a, hints }
  })
  return {
    source: "plugin-auth.json",
    network: false,
    file,
    count: accounts.length,
    usableCount: accounts.filter((a) => a.usable).length,
    accounts,
  }
}