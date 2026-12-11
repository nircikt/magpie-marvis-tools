// probe.mjs —— marvis_probe：对指定模型做一次 served-model 直连探针
//
// 探测逻辑**移植** magpie-marvis/scripts/probe-served-model.mjs 的 servedModel()：
//   POST {BASE_V1}/chat/completions，headers = llmHeaders(acct, {model:slot, scene:"agent_chat",
//   agentTag:"main"})，body {model:slot, stream:true, max_tokens:8, messages:[{role:"user",
//   content:"hi"}]}；读流式首帧直到出现 "model": 就取消，从响应体取实际服务的模型名。
//   判定只认响应体 model（旧快照名不固定），与声明值 expectedServedModel(slot) 比对。
//
// ⚠ 每次调用消耗一次**真实上游请求**：args.acknowledge 必须为 true（调用方确认）。
// ⚠ 0.1.3 冷却护栏（B1）：熔断器（全局共因闸或本账号桶）冷却中默认拒发真实请求
//   ——BUG #7 设备级风控下继续撞探针只会加重风控。args.force:true 才放行。
// ⚠ WS-only 槽（claude-sonnet-4-6 / claude-opus-4-6 / gpt-5.4）直连 HTTP 必 400 4130001，
//   本工具对它们**不发直连请求**，直接返回「需走 PC 客户端 WS relay 探针」的说明，
//   避免白耗一次必败请求（与 loader 的 WS-only 预分流同口径）。
// ⚠ ctx.abort（宿主 55s）透传；本地预算 45s（< 55s 硬限），0.1.3 起计时从惰性 import
//   之前起算（imports + uskey 签名也吃预算）。令牌不进返回值/日志。

import { marvisModule } from "./marvis-src.mjs"
import { readMarvisAccounts, filterAccounts } from "./accounts.mjs"
import { mergeSignal, awaitSignal } from "./signal.mjs"
import { errorCode, sanitizeProbeError } from "./errors.mjs"
import { cooldownGuard } from "./risk.mjs"
import { bizCodeOf, hasErrorEnvelope } from "./envelope.mjs"

const PROBE_TIMEOUT_MS = 45_000

const GATEWAY_LEGACY_DECLARED = Object.freeze({
  "deepseek-v4-flash-external": "deepseek-v4-flash-202605",
  "venus-vision-llm": "default",
})

function declaredSlot(slot, displayBySlot, expectedServedModel) {
  if (Object.hasOwn(displayBySlot, slot)) {
    return { declared: expectedServedModel(slot), declaredReason: null }
  }
  if (Object.hasOwn(GATEWAY_LEGACY_DECLARED, slot)) {
    return { declared: GATEWAY_LEGACY_DECLARED[slot], declaredReason: "gateway_or_legacy_slot_mapping" }
  }
  return { declared: null, declaredReason: "unknown_slot_not_in_provider_TABLE_or_gateway_mapping" }
}


/** SSE 帧分路：data:/[DONE]/注释/其余。注释帧不是证据（可能回显 model 字样）。 */
function classifySseFrame(raw) {
  const line = raw.trim()
  if (!line) return null
  if (line.startsWith(":")) return { kind: "comment" }
  if (line.startsWith("data:")) {
    const payload = line.slice(5).trim()
    if (payload === "[DONE]") return { kind: "done" }
    try { return { kind: "json", payload, j: JSON.parse(payload) } } catch { return { kind: "bad" } }
  }
  return { kind: "other" }
}

function judgeSse(text, status, final = false) {
  const blocks = text.split(/\r?\n\r?\n/)
  const closed = /\r?\n\r?\n$/.test(text)
  const complete = closed ? blocks : blocks.slice(0, -1)
  let sawModel = false
  let modelValue = null
  let doneSeen = false
  let frameCount = 0
  for (const block of complete) {
    const lines = block.split(/\r?\n/)
    const ev = lines.map(classifySseFrame).filter(Boolean)
    if (ev.length === 0) continue
    frameCount += 1
    const frameText = ev.map((e) => e.payload ?? (e.kind === "comment" ? ": comment" : "[DONE]")).join("\n")
    for (const e of ev) {
      if (e.kind === "done") doneSeen = true
      if (e.kind !== "json") continue
      const biz = bizCodeOf(e.j)
      if (biz !== null) {
        return { status, served: null, error: sanitizeProbeError(frameText), code: `http_200_biz_${biz}`, sawModel }
      }
      if (hasErrorEnvelope(e.j)) {
        return { status, served: null, error: sanitizeProbeError(frameText), code: "http_200_error_envelope", sawModel }
      }
      if (typeof e.j?.model === "string" && e.j.model) {
        sawModel = true
        modelValue = e.j.model
      }
    }
  }
  if (modelValue) return { status, served: modelValue, error: null }
  // 还有半帧在路上：不评估（null = 继续读），避免把未完成的帧判成成功或失败。
  if (!final) return null
  return {
    status,
    served: null,
    error: frameCount ? "流结束但没有读到 model 字段" : "上游 200 但响应体里没有完整 SSE 帧",
    code: "no_model",
    sawModel,
    doneSeen,
  }
}

async function servedModel(fetchImpl, url, headers, slot, signal) {
  signal?.throwIfAborted()
  const res = await awaitSignal(fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: slot, stream: true, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    signal,
  }), signal)
  if (!res.ok) {
    return { status: res.status, served: null, error: sanitizeProbeError(await awaitSignal(res.text(), signal)), code: `http_${res.status}` }
  }
  const ct = String(res.headers?.get?.("content-type") ?? "")
  let isJson = /json/i.test(ct)
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let judged = null
  try {
    while (reader) {
      const { done, value } = await awaitSignal(reader.read(), signal)
      if (done) break
      text += decoder.decode(value, { stream: true })
      // content-type 撒谎/缺失时按 body 形状兜底判定 JSON（业务信封不保证 SSE）
      if (!isJson && /^\s*\{/.test(text)) isJson = true
      if (isJson) {
        if (text.length >= 65536) break // JSON 体上限 64KB，防超大错误体
        continue
      }
      judged = judgeSse(text, res.status)
      if (judged && (judged.served || judged.code)) break
    }
    // 上游不发尾空行就关流：只有 EOF 才把最后半个帧当完整帧评估
    if (!isJson && !judged) judged = judgeSse(text, res.status, true)
  } finally {
    await reader?.cancel().catch(() => {})
  }
  if (isJson) {
    let j = null
    try { j = JSON.parse(text) } catch { /* 截断/不可解析 → 落无 model 错误 */ }
    const biz = bizCodeOf(j)
    if (biz !== null) {
      return { status: 200, served: null, error: sanitizeProbeError(text), code: `http_200_biz_${biz}` }
    }
    if (hasErrorEnvelope(j)) {
      return { status: 200, served: null, error: sanitizeProbeError(text), code: "http_200_error_envelope" }
    }
    const served = typeof j?.model === "string" && j.model ? j.model : null
    if (served) return { status: 200, served, error: null }
    return {
      status: 200,
      served: null,
      error: "上游 200 但响应体里没有 model 字段（空成功信封或不可解析）",
      code: "empty_success_envelope",
    }
  }
  return judged ?? { status: res.status, served: null, error: "流结束但没有读到 model 字段", code: "no_model" }
}


/** 第五轮 B2c：probe 失败分类——合并信号的 reason 记录第一触发源：
 *  deadline（AbortSignal.timeout）到期 reason.name==="TimeoutError" → timeout
 *  （与 quota 原生 fetch TimeoutError 同口径）；宿主取消 → aborted；其余走共享 errorCode。 */
function probeFailureCode(err, signal, hostAbort) {
  const reasonName = String(signal?.reason?.name ?? err?.reason?.name ?? "")
  if (err?.name === "TimeoutError" || reasonName === "TimeoutError") return "timeout"
  if (hostAbort?.aborted) return "aborted"
  return errorCode(err)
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
  if (typeof args.model !== "string") {
    throw Object.assign(new Error("args.model 必须是字符串模型名。"), { status: 400 })
  }
  if (args.account !== undefined && typeof args.account !== "string") {
    throw Object.assign(new Error("args.account 必须是字符串账号名（可省略）。"), { status: 400 })
  }
  if (args.force !== undefined && typeof args.force !== "boolean") {
    throw Object.assign(new Error("args.force 必须是布尔值（可省略）。"), { status: 400 })
  }
  const model = args.model.trim()
  if (!model) {
    throw Object.assign(new Error("缺少要探测的模型名（args.model）。"), { status: 400 })
  }
  if (ctx.abort?.aborted) {
    throw Object.assign(new Error("已取消"), { status: 400, code: "cancelled" })
  }
  const startedAt = Date.now()

  const contextMod = await marvisModule("src/context.mjs", options, ["BASE_V1", "DISPLAY_BY_SLOT", "expectedServedModel", "canonicalModelId", "isWsOnlySlot"])
  const { BASE_V1, DISPLAY_BY_SLOT, expectedServedModel, canonicalModelId, isWsOnlySlot } = contextMod
  // R11-D7：isUnavailableModel 是 provider 的本地拦截名单（kimi-k2.5 等已确认持续失败）。
  //   不进 requiredExports——老 provider 无此导出时保持可探（不 501），契约不变。
  const isUnavailableModel = typeof contextMod.isUnavailableModel === "function" ? contextMod.isUnavailableModel : null
  const slot0 = canonicalModelId(model)
  if (typeof slot0 !== "string" || !slot0.trim() || Object.hasOwn(Object.prototype, slot0)) {
    throw Object.assign(
      new Error(`非法模型名「${model}」：归一结果不是字符串或命中原型链键，已拒绝（不发上游请求）。`),
      { status: 400 },
    )
  }
  const slot = slot0

  // WS-only 槽：直连必败，不发请求，返回 relay 探针说明
  if (isWsOnlySlot(slot)) {
    return {
      model,
      slot,
      wsOnly: true,
      served: null,
      declared: declaredSlot(slot, DISPLAY_BY_SLOT, expectedServedModel).declared,
      declaredReason: declaredSlot(slot, DISPLAY_BY_SLOT, expectedServedModel).declaredReason,
      ok: null,
      note:
        `「${slot}」是 WS-only 槽位，只在 Marvis PC 客户端的 WS relay 通道（ws://127.0.0.1:10123/）存在，` +
        `直连 HTTP 必 400 4130001 无效模型 id。本工具不发必败的直连请求。` +
        `要探它：启动并登录 Marvis PC 客户端，走 relay 通道（loader 的 WS-only 预分流会自动经 relay 探针 + mode:relay 透传）；` +
        `relay 可达性可用 marvis_risk_status 的 transport 段（relayReachable）查看。`,
    }
  }

  // R11-D7：已确认持续失败的模型（provider UNAVAILABLE_MODEL_IDS）零请求短路——与
  //   WS-only 预分流同口径：必败请求不发上游（设备级风控在身时白撞只会加重）。
  //   provider loader 的本地拦截同源；这里在账号读取之前返回，零签名零请求。
  if (isUnavailableModel && isUnavailableModel(slot)) {
    const { declared, declaredReason } = declaredSlot(slot, DISPLAY_BY_SLOT, expectedServedModel)
    return {
      model,
      slot,
      wsOnly: false,
      served: null,
      declared,
      declaredReason,
      status: 0,
      ok: null,
      code: "unavailable_model",
      note:
        `「${slot}」在 provider 的本地不可用名单（UNAVAILABLE_MODEL_IDS，已确认两条通道都持续失败）里，` +
        `loader 会本地拦截、不发上游。本工具同口径零请求短路，不白耗一次必败探针。` +
        `要确认上游状态，等 provider 更新名单后再探。`,
    }
  }

  const { file, list } = readMarvisAccounts(ctx.directory)
  if (list.length === 0) {
    throw Object.assign(new Error(`没有找到可用的 marvis 账号：${file}。先登录一个 Marvis 账号。`), { status: 400 })
  }
  const picked = filterAccounts(list, args.account)
  // 0.1.2：指定账号无匹配必须报错，绝不静默改用第一个账号发真实请求（与 quota 同口径）
  if (picked.length === 0) {
    throw Object.assign(new Error(`没有匹配「${args.account}」的 marvis 账号。`), { status: 400 })
  }
  const chosen = picked[0]

  const { declared, declaredReason } = declaredSlot(slot, DISPLAY_BY_SLOT, expectedServedModel)

  if (args.force !== true) {
    const guard = cooldownGuard(options, chosen.acct.openid)
    if (guard) {
      return {
        model,
        slot,
        account: chosen.displayName,
        wsOnly: false,
        declared,
        declaredReason,
        served: null,
        status: 0,
        ok: null,
        blocked: "cooldown",
        code: "breaker_cooldown",
        retryAfterMs: guard.retryAfterMs,
        error: null,
        note:
          `熔断冷却中（${guard.reason}），已拒发真实探针避免加重风控（设备级风控在身时继续撞只会更糟）。` +
          `约 ${Math.ceil(guard.retryAfterMs / 1000)}s 后冷却到期；确要强发请带 force:true（不建议）。`,
      }
    }
  }

  const { llmHeaders } = await marvisModule("src/marvis/protocol.mjs", options, ["llmHeaders"])
  const { directPost } = await marvisModule("src/marvis/directnet.mjs", options, ["directPost"])
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : directPost
  const headers = await llmHeaders(chosen.acct, { model: slot, scene: "agent_chat", agentTag: "main" })

  const remaining = PROBE_TIMEOUT_MS - (Date.now() - startedAt)
  if (remaining <= 500) {
    return {
      model, slot, account: chosen.displayName, wsOnly: false, declared, declaredReason,
      served: null, status: 0, ok: null, code: "budget_exhausted",
      error: null,
      note: `本地预算已耗尽（imports/签名耗时 ${Date.now() - startedAt}ms ≥ 44.5s，剩余 ≤ 500ms 安全余量），未发真实请求。`,
    }
  }

  const signal = mergeSignal(ctx.abort, remaining)
  let r
  try {
    r = await servedModel(fetchImpl, `${BASE_V1}/chat/completions`, headers, slot, signal)
  } catch (err) {
    // 0.1.3（B3）：错误分类码与 quota 同口径（http_*/timeout/aborted/net_*/error）
    // 第五轮 B2c：directPost onAbort 恒造 name:AbortError 无视 signal.reason——
    //   本地预算到期（reason=TimeoutError）归 timeout，不再误读成用户取消。
    r = {
      status: 0,
      served: null,
      error: sanitizeProbeError(err?.message ?? err),
      code: probeFailureCode(err, signal, ctx.abort),
    }
  }
  const ok = declared === null ? null : Boolean(r.served) && r.served === declared
  return {
    model,
    slot,
    account: chosen.displayName,
    wsOnly: false,
    declared,
    declaredReason,
    served: r.served,
    status: r.status,
    ok,
    error: r.error,
    ...(r.code ? { code: r.code } : {}),
    ...(declared === null && r.served
      ? { note: `「${slot}」没有声明值可比对（${declaredReason}），ok=null。served=${r.served} 仅供参考；要探已知槽请用 main-auto / deepseek-v4-pro-external 等注册表槽位名。` }
      : {}),
    ...(declared !== null && !ok && r.served
      ? { note: `这个号被路由到了别的快照：${r.served}（不是声明里的 ${declared}）。要拿回声明模型，改用防降级槽位 deepseek-v4-pro-external。` }
      : {}),
  }
}
