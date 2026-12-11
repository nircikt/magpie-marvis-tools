# CHANGELOG — magpie-marvis-tools

## 0.1.12 — 2026-12-12

**第十三轮全面自检：probe/risk/signal/wallet 行为红 7 项 + M4 取消边界，与 provider 0.9.39 同轮同口径**

全量 **133 tests / 133 pass / 0 fail**、check **41/0**。新增 `tests/tools-r13.test.mjs`
（60 条，全离线 mock fetch + mkdtemp 夹具）。

- **probe**：业务拒绝帧/错误信封的判定顺序与形状收紧，坏形状不再冒充成功。
- **risk**：timing/retryAfter 严格 finite 解析的同口径复核，冷却/超龄/共识常量与 provider
  breaker 镜像逐字一致（1_800_000 / 8h / JITTER 0.1 / consensus 3 / 窗口 10min）。
- **signal**：取消信号在**读 body 之前**已 abort → 判 cancelled（R13-T6）；
  传输已完整、仅在读 body 期间被取消 → 保留 M4 partial-results 语义
  （`abortedBeforeRead` 边界，count=1、pending 保留），不再把已到手的结果吞掉。
- **wallet**：200 + 业务错误码 + data 不当成功钱包；frozen 保守扣减与 provider 原值展示
  的有意分歧保持，双方注释互认（provider usage.mjs 本轮补互认句）。

版本兼容口径更新：实测兼容 magpie-marvis 0.9.37/0.9.38/0.9.39。

## 0.1.11 — 2026-12-12

**第十二轮全面自检：T1~T6 严格信封/finiteNum/textOf 硬化，与 provider 0.9.38 同轮同口径**

全量 **123 tests / 123 pass / 0 fail**、check **41/0**。新增 `tests/tools-r12.test.mjs`
（T1~T7，全离线 mock fetch + mkdtemp 夹具）。

- **T1 probe**：SSE 业务拒绝帧带 model 字段时先判业务码再取 model —— 旧版先正则取
  model，上游拒绝被报成 ok:true 假 ✓。
- **T2 probe**：SSE error 信封（无顶层 code）同样判失败，不因带 model 判成功。
- **T3 probe**：bizCodeOf 拒坏形状 —— `String(code)` 曾让 `[0]`/`["200"]` 冒充成功码。
- **T4 wallet**：200 + 业务错误码 + data 不得当成功钱包（与 provider usage.mjs 同口径）。
- **T5 risk**：timing 的 `Number(null/true/[]/" ")` 伪造 0 样本拉低 p50/p95、
  retryAfter 的 `Number(true)=1` 布尔冒充秒数 —— 全部换严格 finite 解析。
- **T6 accounts**：`String(object/bool/array)` 曾把坏凭据标 usable/hasKey，accessToken
  变 `"[object Object]"` 被拿去签名 —— textOf 严格取值，坏形状拒认。
- **T7**：合法形状回归护栏。

版本兼容口径更新：实测兼容 magpie-marvis 0.9.36/0.9.37/0.9.38。

## 0.1.10 — 2026-12-11

**第十一轮自检修复：脱敏白名单真正双仓逐字同步 + risk 超龄判据镜像 + probe 死条目/拦截名单 + wallet frozen 两分支一致（与 magpie-marvis 0.9.37 同轮）**

基线 0.1.9（97 测试），本轮 +14 条第十一轮回归（`tests/tools-r11.test.mjs`），
全量 **111 tests / 111 pass / 0 fail**，check **41/0**。实测兼容 magpie-marvis 0.9.35/0.9.36/0.9.37。
provider 侧同轮修复见 magpie-marvis 0.9.37（五域 46 项确认、修 44 项）。

- **D-1/D-12（P2/P3，双仓同步声明兑现）**：0.1.9 声称「脱敏豁免收紧（双仓同步）」，实际 tools
  仍是前缀正则（`/i` 使 `[a-z0-9]` 也吃大写），没有 `isKnownModelId` —— `claude-<32个a>`、
  `deepseek-v4-<32hex>`、`gpt-5-<60个a>`、`ERR_<50个A>`、`Err_<24个a>` 原样泄漏；反向过脱敏
  `qwen3-max-2026-01-01-preview`、`deepseek-v5-flash-261017`。含点模型 id
  `gpt-5.4-2026-01-01-preview` 两仓都被长串门切断误脱敏。本轮把 provider 的结构白名单
  （`isKnownModelId` + `MODEL_FAMILY`/`MODEL_VERSION_SEG`/`MODEL_QUALIFIERS` + `sanitizeProbeError`）
  **逐字移植**，长串匹配类加入 `.`，`ERR_` 统一 `/^ERR_[A-Z0-9_]{2,40}$/`（大小写敏感）。
  EOL 归一后两块 **2981 字符逐字一致**（脚本比对 true）；跨仓电池补 lowercase junk / >40 /
  ERR_ 边界 / 含点日期向量。
- **D-3（P2）**：risk 超龄判据 `age > MAX_COOLDOWN_MS`（8h）与 provider breaker 的
  `MAX_COOLDOWN_MS * (1 + JITTER_RATIO)`（8.8h，C6-9 起）漂移 —— openedAt 年龄 ∈ (8h, 8.8h]
  时 provider 仍 open/half-open，tools 报 closed 且 `cooldownGuard=null`（护栏放行真实请求）。
  镜像 `JITTER_RATIO=0.1`，补判据级镜像测试（不再只锁常量）。
- **D-5（P3）**：`lastUpdated` 生产恒 null（provider `writeState` 从不写该字段），且
  `Number(null)=0` 让夹具里的 null 穿透成 epoch 1970。改取状态文件 `statSync().mtimeMs` +
  `Number.isFinite` 守卫（文件不存在 → null），三处 `__meta` 同步；R10-S2 断言随之更新。
- **D-6（P3）**：`GATEWAY_LEGACY_DECLARED.hy3` 死条目 —— `canonicalModelId` 先把 hy3 归一成
  `hy3-preview-agent-real`，永远命中 TABLE（declared=hy4-flash），映射不可达且注释与事实相反。
  删除死条目（保留 flash-external→deepseek-v4-flash-202605、venus-vision-llm→default 两条已核对映射），
  补真实 provider context 用例（旧 stub `canonicalModelId=(m)=>m` 掩盖漂移）。
- **D-7（P3）**：probe 不查 `isUnavailableModel` —— kimi-k2.5（已确认持续失败）仍发真实必败请求，
  与 WS-only 零请求短路的设计自相矛盾。补零请求短路 `code:"unavailable_model"`；
  可选读 `contextMod.isUnavailableModel`，**不进 requiredExports**（老 provider 不 501）。
- **D-8（P3）**：wallet frozen 口径自相矛盾 —— reported 分支（avail==total-used 且 frozen>0）
  保守扣 frozen，derived 分支（无 avail_tokens）不扣，同一钱包少一个字段差 5。两分支统一
  `base = reportedAvail ?? max(0, total-used)` 后保守扣 frozen>0，derived 分支补 assumption 文案。
  （与 provider usage.mjs「frozen 独立诊断不扣」的跨仓差异是有文档的设计选择，未动 provider。）
- **D-11（P3）**：裸 `marvis` 账号键 bench 认、tools 不认（同一份凭据三种结论）。
  `accounts.mjs` 两处统一 `key === "marvis" || key.startsWith("marvis#")`。
- **D-2/D-4/D-9/D-10（provider scripts 侧，同轮）**：doctor 对合法 HTTP 直连配置不再 exit 1
  （非网关生产时探针失败降 info）、非法 `MARVIS_WS_URL` 报「relay 端点非法」而非让用户启动 PC 客户端；
  check.mjs registry package/name 弱断言收紧（漂移副本由放行转红）；bench `--levels` 正整数校验
  否则 exit 2、relay 标签端点取真实 `openclawStatus().url`。

### 记录不改（本轮审计确认）
- wallet/probe 的 finite 归一化与 provider `usage.mjs` 逐字一致（脚本比对 true），未动。
- frozen 的跨仓口径差异（provider 按上报原值、tools 保守扣减）是有意分歧，双方注释互认，未动。
- `marvisModule` requiredExports 契约（context/protocol/directnet）在 0.9.37 全部命中，未扩。

## 0.1.9 — 2026-12-11

**第十轮自检修复：脱敏豁免收紧（双仓同步）+ risk 快照诚实标注 + wallet frozen 语义 + probe 声明映射（与 magpie-marvis 0.9.36 同轮）**

基线 0.1.8（91 测试），本轮 +6 条第十轮回归，全量 **97 tests / 97 pass / 0 fail**，
check **41/0**。实测兼容 magpie-marvis 0.9.34/0.9.35/0.9.36。

- **R10-S1（双仓同步）**：errors.mjs sanitizeProbeError 的 20+ 长串豁免只看前缀
  （deepseek-/hy3-/hy4-/marvis-/claude-/gpt-）—— `gpt-`+40×A 这类真实令牌撞上前缀
  整段漏出。改「已知模型结构 + ERR_ 短码」严格白名单，与 provider
  scripts/probe-served-model.mjs 正本同步（provider 侧 isKnownModelId 结构校验更严，
  跨仓一致性测试锁「共享规则行为一致」）。
- **R10-S2**：risk.mjs 把本地 breaker-state.json 快照当实时信号输出。顶层补
  `source:"breaker_snapshot"`、`stale:true`、`lastUpdated`（读自落盘 lastUpdated，
  无则 null）；timing 摘要的 rawRiskCode/retryAfter 只在日志记录真实存在时透传，
  否则 null（不猜值）。__meta 不进桶列表。
- **R10-S3**：wallet.mjs avail 忽略 frozen —— total/used/frozen/avail 均合法且
  avail===total-used 且 frozen>0 时，保守扣 frozen，标
  `availSource:"derived_minus_frozen"` + 中英文诊断假设（reportedAvail 保留原值）；
  数据一致时保持原值不加字段（R9 精确断言保留）。
- **R10-S4**：probe.mjs 网关 legacy 槽位映射缺口 —— 新增 GATEWAY_LEGACY_DECLARED
  与 declaredSlot()：deepseek-v4-flash-external→deepseek-v4-flash-202605、hy3→hy3、
  venus-vision-llm→default；WS-only 与 unknown 结果均带 declared/declaredReason，
  不再裸 null。

## 0.1.8 — 2026-12-11

**第九轮全面自检：6 项确认修复 + sanitize 双副本同步（与 magpie-marvis 0.9.35 同轮）**

基线 0.1.7（82 测试），本轮 +9 条第九轮回归，全量 **91 tests / 91 pass / 0 fail**，
check **41/0**。实测兼容 magpie-marvis 0.9.33/0.9.34/0.9.35。

- **R9-B1**：risk.mjs cooldownGuard 只认 global.state==="open" 且（有 reason 或 riskScope()==="global"），账号级冷却不再误触发全局守卫。
- **R9-B3**：accounts.mjs expires 严格有限数校验（非法形状不伪造到期时间）。
- **R9-B4**：accounts.mjs displayName 缺失时 maskId(key 去前缀) 兜底，不再裸显 key。
- **R9-B5**：wallet.mjs 输出补 used 字段（看板/卡片口径对齐）。
- **R9-B11**：check.mjs tokenRe 补 JWT（eyJ 头+长段）与 1_ refresh（60+）签名。
- **R9-A3 镜像**：wallet.mjs finite 补 >=0（与 provider usage 同口径）+ 跨仓漂移守卫测试（provider 侧缺失即红）。
- **R9-B7（双仓同步）**：errors.mjs sanitizeProbeError 通用 20+ 掩码豁免已知模型名前缀（deepseek-/hy3-/hy4-/marvis-/claude-/gpt-）与 ERR_ 码；与 provider scripts/probe-served-model.mjs 正本逐字同步，provider 侧新增跨仓一致性测试锁漂移。

## 0.1.7 — 2026-12-11

**第八轮自检修复（离线复现红→绿，零真实上游请求）：**
- **R8-B1（P2）**：wallet.mjs `finite()` 仅 `Number.isFinite(Number(v))` —— `Number([])=0`、`Number([5])=5`、`Number(false)=0`、`Number("0x10")=16`、`Number("1e3")=1000` 骗过守卫，把上游非法/缺失值伪造成数字（agent 误读钱包余额）。改严格守卫：仅接受有限 number 或十进制字符串（trim 后 `/^[+-]?\d+(?:\.\d+)?$/`），数组/对象/布尔/十六进制/指数/纯空白一律 undefined → no_data，绝不伪造 0。与 provider usage.mjs（R8-B2）同口径。
- **R8-B6（P3）**：errors.mjs sanitizeProbeError 先 slice(0,160) 后打码 → 跨 160 边界的令牌被切半各自漏打码；短 mv_/1_（<20）与 typ 首 JWT 漏网。改先打码后截断（Bearer→JWT→mv_/1_ 阈值降到 4→通用 20+→slice），与 provider probe-served-model.mjs 两份同步。
- **R8-B12（P3）**：wallet.mjs 注释误称「与 aipy hasNum 同口径」（aipy 实为 bare Number.isFinite，并不严格）→ 更正注释，严格守卫以本插件为准。

基线 0.1.6（80 测试），本轮 +2 条第八轮回归，全量 **82 tests / 82 pass / 0 fail**，check **41/0**。
实测兼容 magpie-marvis 0.9.33/0.9.34。

## 0.1.6 — 2026-12-11

**第七轮自检修复（离线复现红→绿，零真实上游请求）：**
- **R7-T1（P1）**：wallet.mjs `finite()` 只做 `Number.isFinite(Number(v))` —— `Number(null)=Number("")=Number(false)=Number(" ")=0` 骗过守卫，把上游「没回这个字段」伪造成 0，绕开 no_data 判定（agent 误读「钱包空了/用尽」）。与 usage.mjs / aipy hasNum 同口径：null/布尔/空串/纯空白一律 undefined，绝不伪造 0。
- **R7-S2（P3）**：tools-r6 三条跨仓对照（WS_ONLY_SLOTS/breaker/pacing）在平级 provider 缺失时 `t.skip` 静默跳过 → 契约守卫「环境不符即不跑」的假绿窗口。改 assert.ok 缺失即标红。
- 同步 README 当前版本 / marvis-src 兼容文案至 0.1.6（实测兼容 magpie-marvis 0.9.32/0.9.33）。

基线 0.1.5（79 测试 / check 41），本轮 +1 条第七轮回归（wallet 显式 null/空串/布尔），全量 **80 tests / 80 pass / 0 fail**，check **41/0**。

## 0.1.5 — 2026-12-11

**第六轮审计修复（逐项离线复现红→绿，零真实上游请求）：**
- **T6-3（P3）**：risk.mjs timingStats byType/byStatus 用普通对象当计数 map，err_type=`__proto__` 被 setter 吞、`constructor` 初值是函数被字符串拼接 → 计数丢失/污染。改 Object.create(null)（第五轮 MODEL_ALIASES 原型链 bug 同族，这一处漏修）。
- **T6-8b（P3）**：index.mjs marvis_quota description 仍写「凭据从工作目录读取」（第五轮 B1 后主口径是配置目录，README 已改 description 漏改，agent 读 description 被误导）→ 改配置目录口径（MAGPIE_CONFIG>XDG_CONFIG_HOME>~/.config/magpie + ctx.directory 优先）。
- **D1-D4（P3 文档漂移）**：README 当前版本轮次（第四轮→第五轮→收口第六轮）、测试数归属（66/39 归 0.1.4）、测试命令漏 tools-r5/r6（改 tests\*.test.mjs 通配）、marvis-src.mjs 兼容版本文案同步。D1/D2/D4 回归断言改从 package.json 动态取版本（抗未来升级）。
- **疑似①（加固）**：wallet/probe catch 路径 err.message 未脱敏（Node24 JSON.parse 错误带原文片段）→ sanitizeProbeError 抽到 errors.mjs 共享，wallet/probe catch 均过脱敏闭环。
- **疑似④（守卫）**：新增跨仓常量对照测试（WS_ONLY_SLOTS import provider 真值、breaker 冷却基数/8h 上限/consensus、pacing 默认），防 provider 改默认值时 tools 测试照绿。

基线 0.1.4（66 测试 / check 39），本轮 +13 条第六轮回归，全量 **79 tests / 79 pass / 0 fail**，check **41/0**（+2：quota description 口径守卫、README 测试命令通配守卫）。实测兼容 magpie-marvis 0.9.31/0.9.32。

## 0.1.4 — 2026-12-11

**第五轮审计修复（2026-12-11，逐项离线复现确认）：**
- **B1（P1 核心）**：`ctx.directory` 是宿主会话工作目录而非 magpie 配置目录（二进制实证
  runTool `ctx.directory=process.cwd()`），旧版直接当配置目录读 → 生产 quota/probe 恒 400
  「没找到账号」、login_status count=0。`accounts.mjs` 新增 `magpieConfigDir()`
  （MAGPIE_CONFIG > XDG_CONFIG_HOME/magpie > ~/.config/magpie，与 provider probe 脚本同口径）；
  directory 下有 plugin-auth.json 才直接用（测试注入/显式覆盖），否则回退配置目录；
  `readMarvisAccounts`/`readMarvisRecords` 同用此解析，`file` 字段反映真实解析路径。
- **B2**：errorCode 三盲区——①读 `err.cause.code`/`err.cause.message`/`err.code`
  （原生 fetch 网络错是 TypeError("fetch failed")，errno 在 cause；Bun 直接挂 err.code），
  fetch failed 不再误归 `error`；②中文看门狗文案「TTFB 超时/connect 超时/空闲超时/流式空闲
  超时」归 `timeout`；③读 `err.reason`，probe 侧按合并 signal 的 reason（TimeoutError=预算
  到期）区分 `timeout` 与用户取消 `aborted`——directPost onAbort 恒造 AbortError 无视
  signal.reason 导致的口径分裂已修，与 quota（原生 fetch TimeoutError→timeout）同口径。
- **B3**：probe 原型链守卫——`canonicalModelId("toString"/"constructor")` 经
  `MODEL_ALIASES[id]` 命中 Object.prototype 返回函数，`JSON.stringify({model:fn})` 丢 model
  键、把缺 model 的真实请求发上游；现在非字符串归一结果/原型键直接 400 零请求，
  `DISPLAY_BY_SLOT` 查表改 `Object.hasOwn`（根因在 provider context.mjs 另修）。
- **B9**：`readMarvisRecords` 坏槽 displayName 回退 key——`maskId("")` 返回 truthy
  「未指定账号」，旧 `|| key` 是死代码，多个坏槽显示名全相同无法区分。
- **W1**：`mergeSignal` 无 AbortSignal.any 兜底路径 settle 时摘两路监听（修监听泄漏），
  `ctl.abort(src.reason)` 保留触发源 reason（TimeoutError/用户取消原因）。
- **W6**：check.mjs 钉 README「当前版本」/CHANGELOG 顶版本与 package.json 同步
  （provider check ⑧b 同款守卫）；新增同名测试。
- 轻微：probe `budget_exhausted` note 阈值改准确（≥44.5s、剩余 ≤500ms，不是「≥45s」）；
  login_status 可续期提示兼容老 oauth+access 形状（按 hasKey 动态给 key/access）。
- 明确不做（待复现，不强改）：W2 relayProbe DNS（默认 127.0.0.1 无 DNS，800ms 有界）、
  W3 probe SSE 信封（未见 Marvis 这样下发）、W5 quota directFetch（与 usage 卡片同源设计如此）。
- 测试 47 → 66 条（新增 `tests/tools-r5.test.mjs` 19 条第五轮回归）；check 37 → 39 项。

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
