# magpie-marvis-tools

Marvis 生态的**只读诊断工具**插件（magpie tools 插件，契约 §P5）。与 `magpie-marvis` 平级、
独立 `package.json`，**不注册任何 provider / auth / chat.headers / hooks / middleware / gateway**，
因此对聊天请求热路径零影响；工具只在被调用时惰性运行。

当前版本 **0.1.2**（2026-12-10 二次自检修复，实测兼容 magpie-marvis 0.9.28/0.9.29）。

## 三个工具

| 工具（源码短名） | 网络 | 作用 |
|---|---|---|
| `marvis_quota` | 读上游 `/v3/marvis_get_wallet` | 各账号令牌钱包 `{displayName, avail, total, frozen}`；令牌不进返回值/日志。总预算 45s，超出返回部分结果 + `{timedOut, pending}`；错误项带 `code`（`http_401`/`net_*`/`aborted`/`timeout`/`no_data`）。0.1.2：每账号超时按剩余预算钳制，预算不足导致的超时进 `pending`，不误报账号 timeout |
| `marvis_risk_status` | **零网络** | 熔断器各桶状态与退避（含 account 作用域全局桶残留自愈；`retryAfterMs` 取落盘事件的真实 cooldown，不吃 ±10% jitter）、**跨账号共因闸 consensus（n/windowMs/tripped）**（half-open 不算 tripped）、WS 传输模式（openclaw.json **4 段优先级**解析，relayUrl 全链优先级）与 WS-only 预分流、节奏闸参数（env 推导值，非实时时间轴）、`timing.jsonl` 最近 N 条 p50/p95/错误分布（**文件尾倒读**，跨 64KB 块多字节 UTF-8 安全，不足补读滚动档 `.1`） |
| `marvis_probe` | **一次真实上游请求** | 对指定模型名做 served-model 直连探针；`acknowledge:true` 必填；WS-only 槽不发直连、返回 relay 探针说明。未知槽 `ok=null`；model 值跨 chunk 分裂仍取完整 served；指定账号无匹配直接 400（不静默用第一个账号）；非 200 响应体脱敏 |

工具名由宿主自动加前缀（`magpie-<id>_` / `<plugin>_` 随版本），源码只写短名。

### args（JSON Schema，`additionalProperties:false`）

- `marvis_quota`：`{ account?: string }`
- `marvis_risk_status`：`{ limit?: integer 1..200 }`（默认 50）
- `marvis_probe`：`{ model: string, account?: string, acknowledge: boolean(const:true) }`，required `["model","acknowledge"]`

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
现行令牌在顶层 `key`（`{type:"api", key, refresh?}` 形状），老账号只有 `access` 时兼容回退。
新旧字段并存时取 `key`，绝不拿可能过期的残留 `access` 去签名。返回诊断字段 `credShape`/`hasRefresh`
（不含令牌）。0.1.0 读序写反（access 优先）已修。

## 布局

```
magpie-marvis-tools/
├── package.json          # name/type/main + magpie.name="Marvis Tools" + icon（无 providers/auth）
├── index.mjs             # 唯一导出的工厂，返回 {tool:{...}}
├── src/
│   ├── marvis-src.mjs    # 平级 marvis 的只读惰性 resolver + 导出存在性护栏
│   ├── accounts.mjs      # 从 ctx.directory/plugin-auth.json 读 marvis 账号（key 优先，令牌不外泄）
│   ├── wallet.mjs        # marvis_quota（45s 总预算 + 错误分类 code）
│   ├── risk.mjs          # marvis_risk_status（零网络读本地状态 + consensus + 4 段 openclaw）
│   └── probe.mjs         # marvis_probe（移植 served-model 直连探测，未知槽 ok=null）
├── scripts/
│   └── check.mjs         # 交付自检：manifest/图标/契约真值/源码卫生/凭据读序
└── tests/
    └── tools-behavior.test.mjs
```

## 运行测试与自检（全离线）

```powershell
# $NODE = '<DSH_HOME>\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
& $NODE --test --test-force-exit tests/tools-behavior.test.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $NODE scripts/check.mjs
```

测试全程 mock `fetch`、用 `mkdtemp` 造状态文件，绝不发真实上游请求。
0.1.2 实测：36 测试全过、check 32 项全过（0.1.1 基线 25 测试 / 31 项）。

## 安装（由主会话执行）

见交付报告里的「需要主会话执行的安装/验证命令清单」。
