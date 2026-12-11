# CHANGELOG — magpie-marvis-tools

## 0.1.3 — 2026-12-11

**第四轮全面自检修复（3 路只读审计 + 逐项离线复现）**

新增工具：
- **marvis_login_status**（零网络）：读全部 `marvis#` 记录的登录态形状（oauth/api、顶层
  key、refresh 有无、到期剩余、宿主 lapsed 标记），给 BUG #142 类排障提示
  （api+refresh 不被宿主调度续期、无 refresh 快到期、lapsed 粘性标记）；返回值绝不含令牌。

修复：
- **marvis_probe（A3）**：200 + JSON 业务信封不再当流扫 `{model}` —— 风控信封
  `{code:4100404, model:"main-auto"}` 不再被误诊成「被路由到了别的快照」；
  归一为 `code:"http_200_biz_<code>"`；无 model 的 200 给 `empty_success_envelope`；
  SSE 里的 `data:` 业务拒绝帧同样归一。
- **marvis_probe（B1）**：熔断冷却护栏 —— 共因闸或本账号桶 open 时默认拒发真实探针
  （设备级风控在身时继续撞只会加重），返回 `blocked:"cooldown"` + retryAfterMs；
  `force:true` 才放行。
- **marvis_probe（B2/B3/B4）**：45s 预算从惰性 import 之前起算；错误带分类码
  （http_*/timeout/aborted/net_*/error，与 quota 同口径，抽 `src/errors.mjs`）；
  入口预检 `ctx.abort.aborted` → 400 `cancelled`，零签名零请求。
- **marvis_risk_status（A4）**：`limit:null` 不再被 `Number(null)=0` 钳成 1，回落默认 50。
- **marvis_risk_status（D2）**：transport 段补 `relayReachable`/`relayProbeMs` ——
  本机 TCP 探测 relayUrl（零上游），兑现 probe WS-only note 的承诺；
  `options.relayProbe:false` 可关。
- **marvis_risk_status（B6）**：桶补 `cooldownSource`（event=落盘事件 / formula=公式），
  标明重启后 formula 来源与真实冷却最多差 ±10%。
- **marvis_quota（0.1.3 WIP 收口）**：钱包缺失字段一律 null 绝不伪造 0；全缺 → no_data。
- **marvis_quota（B9）**：宿主取消与预算耗尽分开报（`cancelled` / `budgetExhausted`，
  `timedOut` 保留为并集）；入口预取消 → 400 `cancelled`。
- **共享（B5）**：`src/signal.mjs` mergeSignal 兜底不再丢 deadline
  （旧版 `abort ?? deadline` 在无 AbortSignal.any 时丢弃本地超时）。
- probe 默认传输改 directPost 强制直连（0.1.3 WIP C2 收口，不吃宿主代理的全局 fetch）。

文档/卫生：
- accounts.mjs 头注释更新为 BUG #142 定案的 oauth+key 形状；新增 `readMarvisRecords()`。
- check.mjs 断言四个工具 + probe force 布尔；修正 mask 期望字面量。
- 测试 38 → 47 条（新增 A3/A4/B1/B3/B4/B5/B6/B9/D1/D2 回归）。

## 0.1.2 — 2026-12-10

第三轮自检修复（详见 commit e590fec）：预算钳制超时进 pending、ETIMEDOUT 归 net_*、
consensus half-open 不算 tripped、retryAfterMs 取落盘事件真实 cooldown、mode 不 trim、
relayUrl 全链、stale 自愈、UTF-8 尾倒读、probe 跨 chunk 完整值 + 无匹配 400。

## 0.1.1 — 2026-12-10

审计修复（commit 16d4e48）：probe 未知槽 ok=null、key 优先读序、risk consensus/4 段
openclaw/尾倒读、wallet 45s 预算 + 错误 code、导出护栏、check/icon。

## 0.1.0 — 2026-12-10

首版：marvis_quota / marvis_risk_status / marvis_probe 三工具。
