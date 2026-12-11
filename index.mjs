// magpie-marvis-tools —— Marvis 生态只读诊断工具（tools 插件，契约 §P5）
//
// 入口**只导出一个工厂**，返回 { tool: { <短名>: {description, args, execute} } }。
// 四个工具：
//   · marvis_quota         查各账号令牌钱包（只读上游 /v3/marvis_get_wallet）
//   · marvis_risk_status   零网络读本地熔断 / 节奏 / timing 状态 + relay 可达性（本机 TCP）
//   · marvis_probe         对指定模型做一次 served-model 直连探针（消耗一次真实上游请求；
//                          熔断冷却中默认拒发，force:true 才放行）
//   · marvis_login_status  零网络读各账号登录态形状（oauth/api、refresh、到期、lapsed 提示）
//
// 本插件**不注册任何 chat.headers / hooks / middleware / gateway**，工具只在被调用时
// 惰性运行 —— 对聊天请求热路径零影响。marvis_quota / marvis_probe 只读复用平级
// magpie-marvis 的实现（见 src/marvis-src.mjs），绝不改动它的任何文件。

import { executeQuota } from "./src/wallet.mjs"
import { executeRisk } from "./src/risk.mjs"
import { executeProbe } from "./src/probe.mjs"
import { executeLoginStatus } from "./src/login.mjs"

/**
 * @param {{directory?:string, options?:object, magpie?:object}} input
 * @param {object} options plugins.json 里本条目的 options
 */
async function MarvisToolsPlugin(input = {}, options = {}) {
  const merged = { ...options, ...(input?.options || {}), ...(input?.magpie?.options || {}) }
  return {
    tool: {
      marvis_quota: {
        name: "Marvis Quota",
        description:
          "查询 Marvis 各账号的令牌钱包（可用/总额/冻结），只读上游 /v3/marvis_get_wallet，不写任何配置。" +
          "凭据从 magpie 配置目录（MAGPIE_CONFIG>XDG_CONFIG_HOME>~/.config/magpie）的 plugin-auth.json 读取；" +
          "ctx.directory 含 plugin-auth.json 时优先用之；令牌不会出现在返回值或日志里。",
        args: {
          type: "object",
          properties: {
            account: {
              type: "string",
              description: "只查某个账号（显示名 / openid 片段 / 脱敏标签）；留空查全部账号。",
            },
          },
          required: [],
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return executeQuota(args, ctx, merged)
        },
      },

      marvis_risk_status: {
        name: "Marvis Risk Status",
        description:
          "零网络读取本地状态：熔断器（breaker-state.json 各桶 open/half-open/closed 与退避来源、跨账号共因闸 consensus 配置与是否已 trip）、" +
          "WS 传输模式（按 openclaw.json 4 段优先级解析）、relay 可达性（本机 TCP 探测 relayUrl，零上游）、" +
          "节奏闸参数（env 推导值，非进程实时时间轴）、timing.jsonl 最近 N 条的 p50/p95 与错误分布（文件尾倒读，不足补读滚动档）。" +
          "不发任何上游请求，只在调用时读文件。",
        args: {
          type: "object",
          properties: {
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "timing.jsonl 统计的最近条数（默认 50）。",
            },
          },
          required: [],
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return executeRisk(args, ctx, merged)
        },
      },

      marvis_probe: {
        name: "Marvis Served-Model Probe",
        description:
          "对指定模型名做一次 served-model 直连探针，从响应体首帧读实际服务的模型快照，并与声明值比对。" +
          "⚠ 每次调用消耗一次真实上游请求，必须显式 acknowledge:true 确认。" +
          "熔断冷却中（共因闸/账号桶 open）默认拒发以避免加重设备级风控，force:true 才强制放行。" +
          "WS-only 槽（claude-sonnet-4-6 / claude-opus-4-6 / gpt-5.4）直连必 400 4130001，" +
          "本工具对它们不发直连请求，直接返回需走 PC 客户端 WS relay 探针的说明。",
        args: {
          type: "object",
          properties: {
            model: {
              type: "string",
              description: "要探测的模型槽位名或真实模型名（如 main-auto / deepseek-v4-pro-external / hy3-preview-agent-real）。",
            },
            account: {
              type: "string",
              description: "用哪个账号探测（显示名 / openid 片段）；留空用第一个可用账号。",
            },
            acknowledge: {
              type: "boolean",
              const: true,
              description: "确认本次调用消耗一次真实上游请求（必须为 true）。",
            },
            force: {
              type: "boolean",
              description: "熔断冷却中仍强制发送真实探针（不建议；默认 false）。",
            },
          },
          required: ["model", "acknowledge"],
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return executeProbe(args, ctx, merged)
        },
      },

      marvis_login_status: {
        name: "Marvis Login Status",
        description:
          "零网络读取各 Marvis 账号的登录态形状：记录 type（oauth/api）、是否顶层 key、refresh 有无、" +
          "到期时间与剩余秒、宿主 lapsed 标记、是否可用；并给 BUG #142 类排障提示" +
          "（api+refresh 不被宿主续期、无 refresh 快到期、lapsed 粘性标记等）。" +
          "只读 plugin-auth.json，返回值绝不含令牌本体。",
        args: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return executeLoginStatus(args, ctx, merged)
        },
      },
    },
  }
}

export { MarvisToolsPlugin }