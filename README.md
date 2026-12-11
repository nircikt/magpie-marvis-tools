# magpie-marvis-tools

Marvis 生态的**只读诊断工具**插件（magpie tools 插件，契约 §P5）。与 `magpie-marvis` 平级、
独立 `package.json`，**不注册任何 provider / auth / chat.headers / hooks / middleware / gateway**，
因此对聊天请求热路径零影响；工具只在被调用时惰性运行。

当前版本 **0.1.12**（2026-12-12 第十三轮自检修复，实测兼容 magpie-marvis 0.9.37/0.9.38/0.9.39）。

## 四个工具

| 工具（源码短名） | 网络 | 作用 |
|---|---|---|
| `marvis_quota` | 读上游 `/v3/marvis_get_wallet` | 各账号令牌钱包 `{displayName, avail, total, frozen}`；令牌不进返回值/日志。总预算 45s，超出返回部分结果 + `{timedOut, pending}`；错误项带 `code`（`http_401`/`net_*`/`aborted`/`timeout`/`no_data`）。0.1.2：每账号超时按剩余预算钳制，预算不足导致的超时进 `pending`，不误报账号 timeout。0.1.3：缺失字段一律 `null` 不伪造 0；取消（`cancelled`）与预算耗尽（`budgetExhausted`）分开报 |
| `marvis_risk_status` | **零网络**（relay 可达性只连本机端口） | 熔断器各桶状态与退避（含 account 作用域全局桶残留自愈；`retryAfterMs` 取落盘事件的真实 cooldown，不吃 ±10% jitter；`cooldownSource` 标 event/formula）、**跨账号共因闸 consensus（n/windowMs/tripped）**（half-open 不算 tripped）、WS 传输模式（openclaw.json **4 段优先级**解析，relayUrl 全链优先级）+ **relayReachable 本机 TCP 可达性**、WS-only 预分流、节奏闸参数（env 推导值，非实时时间轴）、`timing.jsonl` 最近 N 条 p50/p95/错误分布（**文件尾倒读**，跨 64KB 块多字节 UTF-8 安全，不足补读滚动档 `.1`）。0.1.3：`limit:null` 回默认 50（不再被钳成 1） |
| `marvis_probe` | **一次真实上游请求** | 对指定模型名做 served-model 直连探针；`acknowledge:true` 必填；WS-only 槽不发直连、返回 relay 探针说明。未知槽 `ok=null`；model 值跨 chunk 分裂仍取完整 served；指定账号无匹配直接 400（不静默用第一个账号）；非 200 响应体脱敏。0.1.3：200+JSON 业务信封按业务码归一（`http_200_biz_<code>`，风控不再误诊成快照降级）；**熔断冷却中默认拒发**（`blocked:"cooldown"`，`force:true` 才放行）；45s 预算含 import/签名；错误带 `code` 分类；默认 directPost 强制直连。第五轮：原型键（`toString` 等）直接 400 零请求、预算到期归 `timeout` 与用户取消区分 |
| `marvis_login_status`（0.1.3 新增） | **零网络** | 读全部 `marvis#` 记录的登录态形状（oauth/api、顶层 key、refresh、到期剩余秒、lapsed 标记、usable）+ BUG #142 类排障提示（api+refresh 不被宿主续期、无 refresh 快到期、lapsed 粘性标记）；返回值绝不含令牌 |

工具名由宿主自动加前缀（`magpie-<id>_` / `<plugin>_` 随版本），源码只写短名。

### args（JSON Schema，`additionalProperties:false`）

- `marvis_quota`：`{ account?: string }`
- `marvis_risk_status`：`{ limit?: integer 1..200 }`（默认 50）
- `marvis_probe`：`{ model: string, account?: string, acknowledge: boolean(const:true), force?: boolean }`，required `["model","acknowledge"]`
- `marvis_login_status`：`{}`

## 依赖：只读复用平级 `magpie-marvis`

`marvis_quota` 的签名/直连 fetch/`BASE` 与 `marvis_probe` 的 `llmHeaders`/`BASE_V1`/
`expectedServedModel` 都**惰性 import 平级 `magpie-marvis` 的实现**（见 `src/marvis-src.mjs`），
保证与卡片额度、直连探针逐字同源，且不复制 native Beacon SDK。前提：两者同在 `plugin-src/` 下、
都用本地路径 spec 就地加载。可用 `options.marvisDir` 或环境变量 `MARVIS_SRC_DIR` 指到 marvis 根目录。

0.1.1：`marvisModule(relPath, options, requiredExports)` 校验导出存在性——marvis 重构改名时
抛 `501 + requiredExports 缺失清单`，而不是模糊的 `TypeError`。

> 本插件只读 marvis 的模块，**绝不改动它的任何文件**。

## 凭据读取（0.1.1 修正）

从 `ctx.directory/plugin-auth.json` 读 `marvis#*` 记录，**`key` 优先**（`v.key || v.access`）：
现行令牌在顶层 `key`（BUG #142 定案的 `{type:"oauth", key, refresh}` 形状），老账号只有 `access` 时兼容回退。
新旧字段并存时取 `key`，绝不拿可能过期的残留 `access` 去签名。返回诊断字段 `credShape`/`hasRefresh`
（不含令牌）。0.1.0 读序写反（access 优先）已修。0.1.3：`readMarvisRecords()` 读**全部**记录
（含坏槽）供 `marvis_login_status` 做形状诊断；坏槽 displayName 回退槽位 key（可区分）。

**配置目录解析（第五轮 B1）**：宿主 execute 的 `ctx.directory` 是**会话工作目录**（二进制实证
`runTool ctx.directory=process.cwd()`），不是 magpie 配置目录。解析序：`ctx.directory` 下有
`plugin-auth.json` 就直接用它（测试注入/显式覆盖），否则回退 `magpieConfigDir()`
（`MAGPIE_CONFIG` > `XDG_CONFIG_HOME/magpie` > `~/.config/magpie`，与 provider probe 脚本同口径）。
返回的 `file` 字段反映真实解析路径；旧版把工作目录当配置目录读，生产恒「没找到账号」。

## 布局

```
magpie-marvis-tools/
├── package.json          # name/type/main + magpie.name="Marvis Tools" + icon（无 providers/auth）
├── index.mjs             # 唯一导出的工厂，返回 {tool:{...}}
├── src/
│   ├── marvis-src.mjs    # 平级 marvis 的只读惰性 resolver + 导出存在性护栏
│   ├── accounts.mjs      # 从 ctx.directory/plugin-auth.json 读 marvis 账号（key 优先，令牌不外泄）
│   ├── signal.mjs        # mergeSignal 共享（无 AbortSignal.any 兜底也不丢 deadline）
│   ├── errors.mjs        # errorCode 分类码共享（wallet/probe 同口径）
│   ├── login.mjs         # marvis_login_status（零网络形状诊断，0.1.3 新增）
│   ├── wallet.mjs        # marvis_quota（45s 总预算 + 错误分类 code）
│   ├── risk.mjs          # marvis_risk_status（零网络读本地状态 + consensus + 4 段 openclaw + relay 可达性）
│   └── probe.mjs         # marvis_probe（直连探测 + 业务信封归一 + 熔断冷却护栏）
├── scripts/
│   └── check.mjs         # 交付自检：manifest/图标/契约真值/源码卫生/凭据读序
└── tests/
    ├── tools-behavior.test.mjs
    ├── tools-r5.test.mjs      # 第五轮审计回归（B1/B2/B3/B9/W1/W6）
    └── tools-r6.test.mjs      # 第六轮自检回归（T6-3/T6-8b/D1-D4/疑似①④）
```

## 运行测试与自检（全离线）

```powershell
# $NODE = '<DSH_HOME>\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
& $NODE --test --test-force-exit tests\*.test.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $NODE scripts/check.mjs
```

测试全程 mock `fetch`、用 `mkdtemp` 造状态文件，绝不发真实上游请求；凭据测试的
`MAGPIE_CONFIG`/`XDG_CONFIG_HOME` 一律指向临时目录，不读真实 `~/.config/magpie`。
0.1.12 第十三轮修复后实测：133 测试全过、check 41 项全过（0.1.11 第十二轮 123/41，0.1.10 第十一轮 111/41，0.1.9 第十轮 97/41，0.1.8 第九轮 91/41，0.1.6 第七轮 80/41，0.1.5 第六轮 79/41，0.1.4 第五轮 66/39，0.1.3 第四轮 47 测试 / 37 项）。
历史版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 安装（由主会话执行）

见交付报告里的「需要主会话执行的安装/验证命令清单」。
