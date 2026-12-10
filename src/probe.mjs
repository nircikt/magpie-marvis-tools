// probe.mjs —— marvis_probe：对指定模型做一次 served-model 直连探针
//
// 探测逻辑**移植** magpie-marvis/scripts/probe-served-model.mjs 的 servedModel()：
//   POST {BASE_V1}/chat/completions，headers = llmHeaders(acct, {model:slot, scene:"agent_chat",
//   agentTag:"main"})，body {model:slot, stream:true, max_tokens:8, messages:[{role:"user",
//   content:"hi"}]}；读流式首帧直到出现 "model": 就取消，从响应体取实际服务的模型名。
//   判定只认响应体 model（旧快照名不固定），与声明值 expectedServedModel(slot) 比对。
//
// ⚠ 每次调用消耗一次**真实上游请求**：args.acknowledge 必须为 true（调用方确认）。
// ⚠ WS-only 槽（claude-sonnet-4-6 / claude-opus-4-6 / gpt-5.4）直连 HTTP 必 400 4130001，
//   本工具对它们**不发直连请求**，直接返回「需走 PC 客户端 WS relay 探针」的说明，
//   避免白耗一次必败请求（与 loader 的 WS-only 预分流同口径）。
// ⚠ ctx.abort（宿主 55s）透传；本地超时 45s（< 55s 硬限）。令牌不进返回值/日志。

import { marvisModule } from "./marvis-src.mjs"
import { readMarvisAccounts, filterAccounts } from "./accounts.mjs"

const PROBE_TIMEOUT_MS = 45_000

function mergeSignal(abort, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs)
  if (abort && typeof AbortSignal.any === "function") return AbortSignal.any([abort, deadline])
  return abort ?? deadline
}

/** 读流式首帧里的 model 字段（移植自 probe-served-model.mjs，读到即取消，不读完整条流） */
async function servedModel(fetchImpl, url, headers, slot, signal) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: slot, stream: true, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    signal,
  })
  if (!res.ok) return { status: res.status, served: null, error: (await res.text()).slice(0, 160) }
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (/"model"\s*:/.test(text)) break
    }
  } finally {
    await reader?.cancel().catch(() => {})
  }
  const served = (/"model"\s*:\s*"([^"]+)"/.exec(text) ?? [])[1] ?? null
  return { status: res.status, served, error: null }
}

/**
 * @param {{model:string, account?:string, acknowledge:boolean}} args
 * @param {{abort?:AbortSignal, directory?:string}} ctx
 * @param {object} options marvisDir / fetch 注入等
 */
export async function executeProbe(args = {}, ctx = {}, options = {}) {
  if (args.acknowledge !== true) {
    throw Object.assign(
      new Error("marvis_probe 每次调用消耗一次真实上游请求，必须显式 acknowledge:true 确认。"),
      { status: 400 },
    )
  }
  const model = String(args.model ?? "").trim()
  if (!model) {
    throw Object.assign(new Error("缺少要探测的模型名（args.model）。"), { status: 400 })
  }

  const { BASE_V1, DISPLAY_BY_SLOT, expectedServedModel, canonicalModelId, isWsOnlySlot } =
    await marvisModule("src/context.mjs", options)
  const slot = canonicalModelId(model)

  // WS-only 槽：直连必败，不发请求，返回 relay 探针说明
  if (isWsOnlySlot(slot)) {
    return {
      model,
      slot,
      wsOnly: true,
      served: null,
      declared: slot in DISPLAY_BY_SLOT ? expectedServedModel(slot) : null,
      ok: null,
      note:
        `「${slot}」是 WS-only 槽位，只在 Marvis PC 客户端的 WS relay 通道（ws://127.0.0.1:10123/）存在，` +
        `直连 HTTP 必 400 4130001 无效模型 id。本工具不发必败的直连请求。` +
        `要探它：启动并登录 Marvis PC 客户端，走 relay 通道（loader 的 WS-only 预分流会自动经 relay 探针 + mode:relay 透传）；` +
        `relay 可达性可用 marvis_risk_status 的 transport 段查看。`,
    }
  }

  const { file, list } = readMarvisAccounts(ctx.directory)
  if (list.length === 0) {
    throw Object.assign(new Error(`没有找到可用的 marvis 账号：${file}。先登录一个 Marvis 账号。`), { status: 400 })
  }
  const picked = filterAccounts(list, args.account)
  const chosen = picked[0] ?? list[0]
  if (!chosen) {
    throw Object.assign(new Error(`没有匹配「${args.account}」的 marvis 账号。`), { status: 400 })
  }

  const { llmHeaders } = await marvisModule("src/marvis/protocol.mjs", options)
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const headers = await llmHeaders(chosen.acct, { model: slot, scene: "agent_chat", agentTag: "main" })
  const declared = slot in DISPLAY_BY_SLOT ? expectedServedModel(slot) : null

  let r
  try {
    r = await servedModel(fetchImpl, `${BASE_V1}/chat/completions`, headers, slot, mergeSignal(ctx.abort, PROBE_TIMEOUT_MS))
  } catch (err) {
    r = { status: 0, served: null, error: String(err?.message ?? err).slice(0, 200) }
  }
  const ok = declared === null ? Boolean(r.served) : Boolean(r.served) && r.served === declared
  return {
    model,
    slot,
    account: chosen.displayName,
    wsOnly: false,
    declared,
    served: r.served,
    status: r.status,
    ok,
    error: r.error,
    ...(declared !== null && !ok && r.served
      ? { note: `这个号被路由到了别的快照：${r.served}（不是声明里的 ${declared}）。要拿回声明模型，改用防降级槽位 deepseek-v4-pro-external。` }
      : {}),
  }
}