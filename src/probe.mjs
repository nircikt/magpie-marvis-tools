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
// R12-T1/T2/T3：业务码 / error 信封判据与 wallet 共用（envelope.mjs）。
//   旧版 String(code) 让 [0]/["200"] 冒充成功码；SSE 拒绝帧回显的 model 不得当成功证据。
import { bizCodeOf, hasErrorEnvelope } from "./envelope.mjs"

const PROBE_TIMEOUT_MS = 45_000

/**
 * R10-S4：gateway / legacy-only 槽位声明。provider src/context.mjs 的 TABLE 没列
 * flash-external / venus-vision-llm 等网关槽，这些槽位不能当 unknown 蒙混。
 * 键是 provider canonicalModelId **之后**的槽名（executeProbe 先归一再查表）：
 *   · deepseek-v4-flash-external / venus-vision-llm 不在 TABLE/别名表，归一后原样
 *     保留，命中本表；值来源：flash-external 取 gateway/models.json aliases 的 name
 *     （上游响应体应回的 model），venus-vision-llm 取 provider context.mjs 注释记载
 *     的实测回显（→ default）。
 * R11-D6：删除死条目 "hy3":"hy3" —— canonicalModelId("hy3") 经 LEGACY_DISPLAY_ALIASES
 *   归一成 hy3-preview-agent-real（在 TABLE，declared=hy4-flash），永远先命中 TABLE，
 *   本表的 hy3 键不可达；旧注释「键是 canonicalModelId 之后的槽名」与 hy3 条目自相矛盾。
 */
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

/** 上游业务码 / error 信封判据见顶部 envelope.mjs 导入（第十二轮抽出，与 wallet 共用）。 */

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

/** SSE 判定：按空行切完整帧，只认顶层 model；判定判据与 JSON 分支同序同组：
 *  业务码（无 choices 豁免——choices 是数组，缺 code 时不产生业务码）→ error 信封 → model。
 *  R13-T1：旧版 model 闭引号即取消，同帧尾部 code/error 尚未到达 → 业务拒绝假 ✓。
 *  R13-T1b：非 final 调用只评估**已收尾的完整帧**（空行结尾）；半帧留待下一块，
 *    因此调用方在没拿到 code/served 时必须继续读，不得提前 break。
 *  R13-T3：model 只认顶层字段——旧版 `^data:.*"model"` 兜底正则会把注释帧与
 *    error 子对象里的 model 当证据，已删除。 */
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

/** 读流式首帧里的 model 字段（判定完成即取消，不读完整条流）。
 *  0.1.3（A3）：200 + JSON 业务信封不再当流扫——风控信封 {code:4100404,...} 里的
 *  "model" 字段会误导成「被路由到了别的快照」。分路：content-type json 或 body 以
 *  { 开头 → 整体解析归一业务码；SSE 才扫 data:/model；无 model 的 200 给明确错误码。 */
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
      // R13-T1：只认**完整帧**（空行收尾）。旧版 model 闭引号即取消，同帧尾部
      //   code/error 尚未到达 → 业务拒绝帧被报成 ok:true 假 ✓（与 JSON 分支自相矛盾）。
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
    // R12-T2：无顶层 code 的 error 信封同样是失败（不得因带 model 判成功）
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
  // R12-T1/T2：先判业务拒绝帧，再取 model（judgeSse 内同序）。
  // R13-T3：model 只认顶层字段（注释帧 / error.model 不算证据）。
  // R13-T1b：读到 model 但未收到 [DONE] → 客户端在流中放弃（约 8 token 即停），
  //   上游只生成开头、不继续计费；照实标注 truncated。
  return judged ?? { status: res.status, served: null, error: "流结束但没有读到 model 字段", code: "no_model" }
}

/** 非 200 响应体/catch 路径的脱敏：0.1.4（第六轮疑似①）抽到 errors.mjs 共享，
 *  wallet 的 catch 也过同一份 sanitizeProbeError（截 160 字 + Bearer/长串打码）。 */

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
  // R13-T8：类型守卫 —— 旧版 String(args.model) 把 ['main-auto']/123 强转成合法名字
  //   后照发真实请求（数组 String() 还会丢掉外层括号）。非字符串一律 400，fetch 前拒。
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
  // 0.1.3（B4）：入口预检——已取消就零签名零请求直接退出
  if (ctx.abort?.aborted) {
    throw Object.assign(new Error("已取消"), { status: 400, code: "cancelled" })
  }
  // 0.1.3（B2）：预算从惰性 import 之前起算（imports + uskey 现签也吃宿主 55s）
  const startedAt = Date.now()

  const contextMod = await marvisModule("src/context.mjs", options, ["BASE_V1", "DISPLAY_BY_SLOT", "expectedServedModel", "canonicalModelId", "isWsOnlySlot"])
  const { BASE_V1, DISPLAY_BY_SLOT, expectedServedModel, canonicalModelId, isWsOnlySlot } = contextMod
  // R11-D7：isUnavailableModel 是 provider 的本地拦截名单（kimi-k2.5 等已确认持续失败）。
  //   不进 requiredExports——老 provider 无此导出时保持可探（不 501），契约不变。
  const isUnavailableModel = typeof contextMod.isUnavailableModel === "function" ? contextMod.isUnavailableModel : null
  const slot0 = canonicalModelId(model)
  // 0.1.3（第五轮 B3）：原型链守卫——canonicalModelId("toString"/"constructor") 经
  //   MODEL_ALIASES[id] 命中 Object.prototype 返回函数/对象；JSON.stringify({model:fn})
  //   会丢 model 键，把缺 model 的真实请求发上游。非字符串归一结果或原型键 → 400，
  //   绝不发请求（根因在 provider context.mjs 另修，这里是 probe 侧自保）。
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

  // 0.1.1：只有 TABLE 里的已知槽才有声明值可比。未知槽（canonicalModelId 原样返回、
  // 不在 DISPLAY_BY_SLOT）declared=null，此时 ok 必须是 null（无从判定），
  // 绝不能退化成「有 served 就算 ok=true」——那会把上游任意快照静默判成 ✓。
  // 第五轮 B3：Object.hasOwn 查表，`in` 会命中原型链（"toString" in obj 恒 true）。
  const { declared, declaredReason } = declaredSlot(slot, DISPLAY_BY_SLOT, expectedServedModel)

  // 0.1.3（B1）：熔断冷却中默认拒发真实请求（force:true 才放行）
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
  // 0.1.3：默认走 marvis 的 node:https 强制直连（directPost），不再用 globalThis.fetch。
  //   宿主是 Bun 且带 HTTPS_PROXY（每次 plugin on 日志可见），Bun 的全局 fetch 会把请求
  //   交给代理——clash 没开时探针 ECONNRESET，而 provider 补全（directPost）照常。
  //   探针是一次真实补全请求，必须与主路径同链路（directnet.mjs 已实测记录该失败形态）。
  //   options.fetch 仍可注入（测试 mock）；directPost 的类 Response 提供 ok/status/body/text。
  const { directPost } = await marvisModule("src/marvis/directnet.mjs", options, ["directPost"])
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : directPost
  const headers = await llmHeaders(chosen.acct, { model: slot, scene: "agent_chat", agentTag: "main" })

  // 0.1.3（B2）：剩余预算不足就不发（imports + 签名吃掉的余量要 accounting）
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
      // 0.1.4（第六轮疑似①）：catch 路径也过脱敏——异常消息可能回显 Bearer/长 openid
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
