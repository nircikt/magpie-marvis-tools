// magpie-marvis-tools —— Marvis 生态只读诊断工具（tools 插件，契约 §P5）
//
// 入口**只导出一个工厂**，返回 { tool: { <短名>: {description, args, execute} } }。
// 三个工具：
//   · marvis_quota        查各账号令牌钱包（只读上游 /v3/marvis_get_wallet）
//   · marvis_risk_status  零网络读本地熔断 / 节奏 / timing 状态
//   · marvis_probe        对指定模型做一次 served-model 直连探针（消耗一次真实上游请求）
//
// 本插件**不注册任何 chat.headers / hooks / middleware / gateway**，工具只在被调用时
// 惰性运行 —— 对聊天请求热路径零影响。marvis_quota / marvis_probe 只读复用平级
// magpie-marvis 的实现（见 src/marvis-src.mjs），绝不改动它的任何文件。

import { executeQuota } from "./src/wallet.mjs"
import { executeRisk } from "./src/risk.mjs"
import { executeProbe } from "./src/probe.mjs"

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
          "凭据从工作目录的 plugin-auth.json 读取；令牌不会出现在返回值或日志里。",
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
          "零网络读取本地状态：熔断器（breaker-state.json 各桶 open/half-open/closed 与退避、跨账号共因闸 consensus 配置与是否已 trip）、" +
          "WS 传输模式（按 openclaw.json 4 段优先级解析）与 WS-only 预分流开关、节奏闸参数（env 推导值，非进程实时时间轴）、" +
          "timing.jsonl 最近 N 条的 p50/p95 与错误分布（文件尾倒读，不足补读滚动档）。" +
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
          },
          required: ["model", "acknowledge"],
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return executeProbe(args, ctx, merged)
        },
      },
    },
  }
}

export { MarvisToolsPlugin }