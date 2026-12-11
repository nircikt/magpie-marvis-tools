// tests/tools-r11.test.mjs —— round 11 D-domain regressions (all offline).
//
// D-1/D-12  sanitize whitelist synced verbatim with provider probe-served-model.mjs
//           (structural model-id whitelist + case-sensitive ERR_ + dotted long runs).
// D-3       risk over-age judgement mirrors breaker.mjs MAX_COOLDOWN_MS*(1+JITTER_RATIO).
// D-5       breaker.lastUpdated = state-file mtimeMs (never Number(null)=0).
// D-6       GATEWAY_LEGACY_DECLARED hy3 dead entry removed; real provider context case.
// D-7       probe short-circuits isUnavailableModel slots with zero requests.
// D-8       wallet derived branch deducts frozen like the reported branch.
// D-11      bare "marvis" account key accepted (bench already accepted it).
//
// No upstream request is sent: fetch is mocked; all state is a mkdtemp fixture;
// MARVIS_NATIVE_DIR points at an empty temp dir (never the real ~/.magpie-marvis-native).

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createHash } from "node:crypto"

import * as entry from "../index.mjs"
import * as errorsNS from "../src/errors.mjs"
import { readMarvisAccounts, readMarvisRecords } from "../src/accounts.mjs"
import { executeRisk, cooldownGuard } from "../src/risk.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")
const MARVIS_ROOT = join(HERE, "..", "..", "magpie-marvis")
// "[已脱敏]" built from code points so this file never carries corruptible CJK.
const MASK = "[" + String.fromCharCode(0x5df2, 0x8131, 0x654f) + "]"

// uskey 现签走随机兜底 + 假 qimei：全程不碰 DLL、不出网（与 tools-behavior 同款）。
const EMPTY_NATIVE = mkdtempSync(join(tmpdir(), "tmp-marvis-r11-native-"))
process.env.MARVIS_NATIVE_DIR = EMPTY_NATIVE
process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_QIMEI36 = "a".repeat(36)
process.env.MARVIS_USKEY_URL = ""
delete process.env.MARVIS_WS_MODE

const temps = [EMPTY_NATIVE]
process.on("exit", () => {
  for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch { /* already gone */ } }
})
function tmpDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-r11-${tag}-`))
  temps.push(d)
  return d
}
function writeAuth(dir, entries) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
}
function writeBreaker(dir, accounts, extra = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "breaker-state.json"), JSON.stringify({ version: 2, accounts, ...extra }), "utf8")
}
function jsonResponse(obj) {
  const chunks = [new TextEncoder().encode(JSON.stringify(obj))]
  let i = 0
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : null) },
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) },
    text: async () => JSON.stringify(obj),
  }
}
function streamResponse(model) {
  const chunks = [new TextEncoder().encode(`data: ${JSON.stringify({ model, choices: [] })}\n\n`)]
  let i = 0
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) },
    text: async () => "",
  }
}
function mockFetch(handler) {
  const calls = []
  const fn = async (url, init) => { calls.push({ url: String(url), init }); return handler(url, init) }
  fn.calls = calls
  return fn
}
function stubMarvisDir() {
  const stub = tmpDir("stub")
  mkdirSync(join(stub, "src", "marvis"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"),
    `export const BASE_V1="https://stub.example/v1";
     export const DISPLAY_BY_SLOT={"main-auto":"deepseek-v4-1-flash-261017"};
     export const expectedServedModel=(s)=>DISPLAY_BY_SLOT[s]??s;
     export const canonicalModelId=(m)=>m;
     export const isWsOnlySlot=()=>false;`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "protocol.mjs"), `export const llmHeaders=async()=>({});`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"), `export const directPost=async()=>{throw new Error('unused')};`, "utf8")
  return stub
}
const bucketKeyOf = (openid) => createHash("sha256").update(String(openid).trim()).digest("hex").slice(0, 12)

// ---------------- D-1 / D-12: sanitize mirror (behavioral battery) ----------------

const KEEP_IDS = [
  "deepseek-v4-1-flash-261017",
  "deepseek-v4-1-flash-261017-antidowngrade",
  "deepseek-v4-flash-ga-260731",
  "deepseek-v4-flash-202605",
  "hy3-preview-agent-real",
  "hy4-flash-preview-261017",
  "claude-sonnet-4-6-20261017",
  "gpt-5.4-preview-261017",
  "gpt-5.4-2026-01-01-preview",     // D-12: dotted date id must survive as ONE run
  "qwen3-max-2026-01-01-preview",   // D-1: provider keeps it; tools prefix regex over-masked it
  "deepseek-v5-flash-261017",       // D-1: provider keeps it; tools only knew deepseek-v4-
  "marvis-image",
  "ERR_MODEL_UNAVAILABLE",
  "ERR_" + "A".repeat(16),          // 20 chars: hits the generic gate, ERR_ exempt (lower bound)
  "ERR_" + "A".repeat(40),          // 44 chars: ERR_[A-Z0-9_]{2,40} upper bound still kept
]
const MASK_TOKENS = [
  "claude-" + "a".repeat(32),       // lowercase junk behind a known family prefix
  "deepseek-v4-" + "f".repeat(32),  // hex-ish junk (old /i regex ate uppercase too)
  "gpt-5-" + "a".repeat(60),        // total length > 40
  "hy3-" + "c".repeat(24) + "0",
  "marvis-" + "9".repeat(22),
  "ERR_" + "A".repeat(41),          // 45 chars: over the {2,40} bound
  "Err_" + "a".repeat(24),          // ERR_ is case-SENSITIVE
  "err_" + "a".repeat(24),
  "Z".repeat(40),
]

test("D-1/D-12 mirror: tools sanitize keeps/masks exactly what provider sanitize keeps/masks", async () => {
  const provider = await import(pathToFileURL(join(MARVIS_ROOT, "scripts", "probe-served-model.mjs")).href)
  for (const id of KEEP_IDS) {
    const input = `served ${id} ok`
    const toolsOut = errorsNS.sanitizeProbeError(input)
    const provOut = provider.sanitizeProbeError(input)
    assert.ok(toolsOut.includes(id), `tools must keep ${id} readable -> ${toolsOut}`)
    assert.ok(provOut.includes(id), `provider must keep ${id} readable -> ${provOut}`)
    assert.equal(toolsOut, provOut, `shared rules drift on keep vector: ${id}`)
  }
  for (const tok of MASK_TOKENS) {
    const input = `leak ${tok} end`
    const toolsOut = errorsNS.sanitizeProbeError(input)
    const provOut = provider.sanitizeProbeError(input)
    assert.ok(!toolsOut.includes(tok), `tools must mask ${tok} -> ${toolsOut}`)
    assert.ok(toolsOut.includes(MASK), `tools mask placeholder present for ${tok}`)
    assert.ok(!provOut.includes(tok), `provider must mask ${tok} -> ${provOut}`)
    assert.equal(toolsOut, provOut, `shared rules drift on mask vector: ${tok}`)
  }
})

test("D-12: dotted long run is masked as ONE token (no <20 remnant after the dot)", () => {
  // "opaque.<30 chars>" -- pre-fix the dot split the run and the tail could survive
  // as a separate <20 remnant or be exempted piecewise. Whole run must be masked.
  const secret = "opaque." + "b".repeat(30)
  const out = errorsNS.sanitizeProbeError(`echo ${secret} tail`)
  assert.ok(!out.includes("b".repeat(10)), "no remnant of the dotted secret survives")
  assert.ok(out.includes(MASK))
})

// ---------------- D-3: over-age judgement mirrors breaker jitter ceiling ----------------

test("D-3 judgement mirror: openedAt age in (8h, 8h*(1+JITTER)] keeps cooldown; guard trips", async () => {
  const breakerSrc = readFileSync(join(MARVIS_ROOT, "src", "breaker.mjs"), "utf8")
  const jm = /const JITTER_RATIO = ([0-9.]+)/.exec(breakerSrc)
  assert.ok(jm, "provider breaker.mjs JITTER_RATIO must be discoverable for the mirror")
  const MAX = 8 * 60 * 60 * 1000
  const ceiling = MAX * (1 + Number(jm[1])) // provider loadState over-age threshold
  const now = Date.now()
  const openid = "openidD3A"
  const key = bucketKeyOf(openid)

  // age strictly between 8h and the jittered ceiling: provider KEEPS the cooldown.
  for (const age of [MAX + 1_000, MAX + 0.4 * 3_600_000, ceiling - 60_000]) {
    const dir = tmpDir("d3-in")
    writeBreaker(dir, {
      [key]: { consecutiveOpens: 3, openedAt: now - age, failures: 9, events: [{ type: "open", cooldownMs: ceiling }] },
    })
    const out = await executeRisk({}, {}, { nativeDir: dir, relayProbe: false })
    const b = out.breaker.buckets.find((x) => x.bucket === key)
    assert.ok(b, "account bucket present")
    assert.equal(b.state, "open", `age=${age}ms is inside the provider cooldown window, must stay open`)
    assert.ok(b.retryAfterMs > 0, "retryAfterMs must reflect the remaining cooldown")
    assert.equal(out.breaker.anyOpen, true)
    const guard = cooldownGuard({ nativeDir: dir }, openid)
    assert.ok(guard && guard.tripped === true, `cooldownGuard must block the real probe at age=${age}ms`)
  }

  // age just above the ceiling: provider discards openedAt -> closed, guard releases.
  const dirOver = tmpDir("d3-over")
  writeBreaker(dirOver, {
    [key]: { consecutiveOpens: 3, openedAt: now - (ceiling + 60_000), failures: 9, events: [{ type: "open", cooldownMs: ceiling }] },
  })
  const over = await executeRisk({}, {}, { nativeDir: dirOver, relayProbe: false })
  const bo = over.breaker.buckets.find((x) => x.bucket === key)
  assert.equal(bo.state, "closed", "over-age beyond the jittered ceiling must discard the cooldown")
  assert.equal(cooldownGuard({ nativeDir: dirOver }, openid), null)
})

test("D-3 judgement mirror: global consensus bucket in (8h, ceiling] still reports tripped", async () => {
  const MAX = 8 * 60 * 60 * 1000
  const dir = tmpDir("d3-global")
  const now = Date.now()
  writeBreaker(dir, {
    "*": { consecutiveOpens: 2, openedAt: now - (MAX + 0.4 * 3_600_000), failures: 12, reason: "cross-account", events: [{ type: "cross-account", cooldownMs: MAX * 1.1 }] },
  })
  const out = await executeRisk({}, {}, { nativeDir: dir, relayProbe: false })
  assert.equal(out.breaker.consensus.tripped, true, "8.4h-old cross-account cooldown is still active (provider keeps it)")
  assert.ok(out.breaker.consensus.globalRetryAfterMs > 0)
})

// ---------------- D-5: lastUpdated = state file mtimeMs ----------------

test("D-5: lastUpdated comes from breaker-state.json mtimeMs, never Number(null)=0", async () => {
  const dir = tmpDir("d5-null")
  writeBreaker(dir, { "*": { consecutiveOpens: 0, openedAt: 0, failures: 0 } }, { lastUpdated: null })
  const out = await executeRisk({}, {}, { nativeDir: dir, relayProbe: false })
  const mtime = statSync(join(dir, "breaker-state.json")).mtimeMs
  assert.equal(typeof out.breaker.lastUpdated, "number", "null JSON field must not become epoch 0")
  assert.ok(Number.isFinite(out.breaker.lastUpdated))
  assert.equal(out.breaker.lastUpdated, mtime, "lastUpdated is the state file mtimeMs")
  assert.ok(out.breaker.lastUpdated > 0)
})

test("D-5: stale/absent JSON lastUpdated field is ignored in favor of mtimeMs; missing file -> null", async () => {
  const dir = tmpDir("d5-stale")
  writeBreaker(dir, { "*": { consecutiveOpens: 0, openedAt: 0, failures: 0 } }, { lastUpdated: 12345 })
  const out = await executeRisk({}, {}, { nativeDir: dir, relayProbe: false })
  const mtime = statSync(join(dir, "breaker-state.json")).mtimeMs
  assert.equal(out.breaker.lastUpdated, mtime, "provider writeState never writes lastUpdated; mtime is the truth")

  const empty = tmpDir("d5-missing")
  const none = await executeRisk({}, {}, { nativeDir: empty, relayProbe: false })
  assert.equal(none.breaker.lastUpdated, null, "no state file -> null, not 0")
})

// ---------------- D-6: hy3 dead entry removed; real provider context ----------------

test("D-6: real provider context maps hy3 -> hy3-preview-agent-real (declared hy4-flash), not the dead table entry", async () => {
  const dir = tmpDir("d6-auth")
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
  const fetchImpl = mockFetch(async () => jsonResponse({ model: "hy4-flash", choices: [] }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl, relayProbe: false })
  const out = await plugin.tool.marvis_probe.execute({ model: "hy3", acknowledge: true, force: true }, { directory: dir })
  assert.equal(out.slot, "hy3-preview-agent-real", "canonicalModelId normalizes the legacy display name")
  assert.equal(out.declared, "hy4-flash", "declared comes from provider TABLE, not GATEWAY_LEGACY_DECLARED")
  assert.equal(out.ok, true)
  assert.equal(fetchImpl.calls.length, 1)
})

test("D-6: with identity canonicalModelId stub, hy3 is unknown (dead entry removed); flash/venus mappings kept", async () => {
  const dir = tmpDir("d6-stub-auth")
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
  const stub = stubMarvisDir()
  const fetchImpl = mockFetch(async () => jsonResponse({ model: "deepseek-v4-flash-202605", choices: [] }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl, relayProbe: false })
  const hy3 = await plugin.tool.marvis_probe.execute({ model: "hy3", acknowledge: true, force: true }, { directory: dir })
  assert.equal(hy3.declared, null, "hy3 key was unreachable in production (canonicalModelId runs first) -- removed")
  assert.equal(hy3.declaredReason, "unknown_slot_not_in_provider_TABLE_or_gateway_mapping")
  const flash = await plugin.tool.marvis_probe.execute({ model: "deepseek-v4-flash-external", acknowledge: true, force: true }, { directory: dir })
  assert.equal(flash.declared, "deepseek-v4-flash-202605", "verified gateway alias mapping stays")
  const venus = await plugin.tool.marvis_probe.execute({ model: "venus-vision-llm", acknowledge: true, force: true }, { directory: dir })
  assert.equal(venus.declared, "default", "verified legacy echo mapping stays")
})

// ---------------- D-7: unavailable-model short-circuit (zero requests) ----------------

test("D-7: kimi-k2.5 (confirmed persistently failing) is short-circuited with zero upstream requests", async () => {
  const dir = tmpDir("d7-auth")
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
  const fetchImpl = mockFetch(async () => streamResponse("kimi-k2.5"))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT, fetch: fetchImpl, relayProbe: false })
  for (const model of ["kimi-k2.5", " Kimi-K2.5 "]) {
    const out = await plugin.tool.marvis_probe.execute({ model, acknowledge: true }, { directory: dir })
    assert.equal(out.code, "unavailable_model", `${model} must hit the local denylist short-circuit`)
    assert.equal(out.served, null)
    assert.equal(out.ok, null)
    assert.ok(String(out.note ?? "").length > 0, "short-circuit must explain itself")
  }
  assert.equal(fetchImpl.calls.length, 0, "no real request for a confirmed-failing model (WS-only parity)")
})

test("D-7 compat: stub context without isUnavailableModel export still probes (no 501 contract break)", async () => {
  const dir = tmpDir("d7-stub-auth")
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
  const stub = stubMarvisDir()
  const fetchImpl = mockFetch(async () => jsonResponse({ model: "deepseek-v4-1-flash-261017", choices: [] }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl, relayProbe: false })
  const out = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true, force: true }, { directory: dir })
  assert.equal(out.ok, true, "older provider without the denylist export must keep working")
  assert.equal(fetchImpl.calls.length, 1)
})

// ---------------- D-8: wallet derived branch frozen consistency ----------------

test("D-8: derived avail (no avail_tokens) deducts frozen exactly like the reported branch", async () => {
  const dir = tmpDir("d8-auth")
  writeAuth(dir, {
    "marvis#w": { accountId: "W", access: "TOKEN-w", metadata: { openid: "openidW", guid: "gw", loginType: "1" } },
  })
  const realFetch = globalThis.fetch
  let payload = { total_tokens: "100", used_tokens: "10", frozen_tokens: "5" } // derived branch
  globalThis.fetch = mockFetch(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: payload }) }))
  try {
    const plugin = await entry.MarvisToolsPlugin({}, {})
    const derived = (await plugin.tool.marvis_quota.execute({}, { directory: dir })).accounts[0]
    assert.equal(derived.avail, 85, "pre-fix derived branch reported 90 (frozen not deducted)")
    assert.equal(derived.availSource, "derived_minus_frozen")
    assert.ok(typeof derived.assumption === "string" && derived.assumption.length > 0, "assumption must be stated")
    payload = { total_tokens: "100", used_tokens: "10", frozen_tokens: "5", avail_tokens: "90" } // reported branch
    const reported = (await plugin.tool.marvis_quota.execute({}, { directory: dir })).accounts[0]
    assert.equal(reported.avail, 85)
    assert.equal(reported.avail, derived.avail, "both branches must agree on the same wallet shape")
    assert.equal(reported.availSource, "derived_minus_frozen")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("D-8: frozen=0 / absent keeps plain derived avail; already-net reported avail stays reported", async () => {
  const dir = tmpDir("d8-zero")
  writeAuth(dir, {
    "marvis#w": { accountId: "W", access: "TOKEN-w", metadata: { openid: "openidW", guid: "gw", loginType: "1" } },
  })
  const realFetch = globalThis.fetch
  let payload = { total_tokens: "100", used_tokens: "10", frozen_tokens: "0" }
  globalThis.fetch = mockFetch(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: payload }) }))
  try {
    const plugin = await entry.MarvisToolsPlugin({}, {})
    const zero = (await plugin.tool.marvis_quota.execute({}, { directory: dir })).accounts[0]
    assert.equal(zero.avail, 90)
    assert.equal(zero.availSource, "derived")
    assert.equal(zero.assumption, undefined)
    payload = { total_tokens: "100", used_tokens: "10" }
    const absent = (await plugin.tool.marvis_quota.execute({}, { directory: dir })).accounts[0]
    assert.equal(absent.avail, 90)
    assert.equal(absent.availSource, "derived")
    payload = { total_tokens: "100", used_tokens: "10", frozen_tokens: "5", avail_tokens: "85" }
    const net = (await plugin.tool.marvis_quota.execute({}, { directory: dir })).accounts[0]
    assert.equal(net.avail, 85, "upstream already net of frozen -> keep as reported")
    assert.equal(net.availSource, "reported")
    assert.equal(net.assumption, undefined)
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---------------- D-11: bare "marvis" account key ----------------

test("D-11: readMarvisAccounts/readMarvisRecords accept the bare 'marvis' key (bench parity)", async () => {
  const dir = tmpDir("d11-auth")
  writeAuth(dir, {
    marvis: { type: "oauth", key: "TOKEN-bare", accountId: "Bare", metadata: { openid: "openidBARE123", guid: "gb", loginType: "1" } },
    "marvis#x": { access: "TOKEN-x", accountId: "X", metadata: { openid: "openidX123", guid: "gx" } },
    "other#y": { access: "TOKEN-y", metadata: { openid: "openidY" } },
    "marvis#bad": { access: "TOKEN-bad", metadata: {} }, // no openid -> still skipped
  })
  const { list } = readMarvisAccounts(dir)
  assert.equal(list.length, 2, "bare marvis + marvis#x; other#y and bad slot excluded")
  const bare = list.find((a) => a.key === "marvis")
  assert.ok(bare, "bare key must be readable")
  assert.equal(bare.acct.accessToken, "TOKEN-bare")
  assert.equal(bare.displayName, "Bare")
  const { list: records } = readMarvisRecords(dir)
  assert.equal(records.length, 3, "records include the bad marvis# slot for shape diagnosis")
  const bareRec = records.find((r) => r.key === "marvis")
  assert.ok(bareRec, "records must include the bare key")
  assert.equal(bareRec.usable, true)
  assert.equal(bareRec.hasKey, true)
})

test("D-11: bare-key displayName fallback masks openid; quota/probe run on a bare-key-only fixture", async () => {
  const dir = tmpDir("d11-only")
  writeAuth(dir, {
    marvis: { type: "oauth", key: "TOKEN-bare", metadata: { openid: "openidBARE987654", guid: "gb", loginType: "1" } },
  })
  const { list } = readMarvisAccounts(dir)
  assert.equal(list.length, 1)
  assert.equal(list[0].displayName, "open…7654", "no accountId -> maskId(openid), never the raw key/openid")
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = mockFetch(async () => {
    calls += 1
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { total_tokens: "10", used_tokens: "1", avail_tokens: "9" } }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, {})
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    assert.equal(out.count, 1, "quota must find the bare-key account")
    assert.equal(calls, 1)
    assert.ok(!JSON.stringify(out).includes("TOKEN-bare"), "token never leaks")
  } finally {
    globalThis.fetch = realFetch
  }
})