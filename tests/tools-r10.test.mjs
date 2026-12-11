// tests/tools-r10.test.mjs —— round 10 output-field regressions (all offline).
// Covers: strict sanitize whitelist, risk snapshot semantics, wallet frozen
// conservatism, and gateway/legacy declared-slot mapping for marvis_probe.
// No upstream request is sent: fetch is mocked and all state is a mkdtemp fixture.

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import * as entry from "../index.mjs"
import * as errorsNS from "../src/errors.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")
const MASK = "[" + String.fromCharCode(0x5df2, 0x8131, 0x654f) + "]"

process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_QIMEI36 = "a".repeat(36)
process.env.MARVIS_USKEY_URL = ""
delete process.env.MARVIS_WS_MODE

const temps = []
process.on("exit", () => {
  for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch { /* already gone */ } }
})
function tmpDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-r10-${tag}-`))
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
function mockFetch(handler) {
  const calls = []
  const fn = async (url, init) => { calls.push({ url: String(url), init }); return handler(url, init) }
  fn.calls = calls
  return fn
}
function stubMarvisDir() {
  const stub = tmpDir("stub-probe")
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

// ---------------- R10-S1 strict sanitize whitelist ----------------

test("R10-S1: gpt-AAAA long token is masked; unknown long prefixes are not exempt", () => {
  const secret = "gpt-" + "A".repeat(40)
  const out = errorsNS.sanitizeProbeError(`served ${secret} done`)
  assert.ok(!out.includes(secret), `gpt-AAAA must be masked, got: ${out}`)
  assert.ok(out.includes(MASK), "mask placeholder present")
})

test("R10-S1: known model ids and ERR_ codes stay readable", () => {
  for (const id of ["deepseek-v4-1-flash-261017", "hy3-preview-agent-real", "hy4-flash-preview-261017", "claude-sonnet-4-6-20261017", "gpt-5.4-preview-261017"]) {
    const out = errorsNS.sanitizeProbeError(`served ${id} ok`)
    assert.ok(out.includes(id), `known id must stay readable: ${id} -> ${out}`)
  }
  const code = errorsNS.sanitizeProbeError("upstream code ERR_MODEL_UNAVAILABLE happened")
  assert.ok(code.includes("ERR_MODEL_UNAVAILABLE"), "ERR_ code kept")
})

// ---------------- R10-S2 risk snapshot semantics ----------------

test("R10-S2: riskStatus breaker section has source/stale/lastUpdated, no invented rawRiskCode/retryAfter", async () => {
  const dir = tmpDir("risk-snapshot")
  const now = Date.now()
  writeBreaker(dir, {
    "*": { consecutiveOpens: 1, openedAt: now - 60_000, failures: 9, reason: "cross-account" },
  }, { lastUpdated: now - 1000 })
  const plugin = await entry.MarvisToolsPlugin({}, { nativeDir: dir, relayProbe: false })
  const out = await plugin.tool.marvis_risk_status.execute({}, {})
  assert.equal(out.breaker.source, "breaker_snapshot")
  assert.equal(out.breaker.stale, true, "snapshot is not live breaker state")
  // R11-D5: lastUpdated is the state file mtimeMs (provider writeState never writes the
  // JSON lastUpdated field; the old JSON-field read was production-null / Number(null)=0).
  assert.equal(out.breaker.lastUpdated, statSync(join(dir, "breaker-state.json")).mtimeMs, "lastUpdated = breaker-state.json mtimeMs")
  assert.equal(out.breaker.rawRiskCode, undefined, "no timing risk code fabricated")
  assert.equal(out.breaker.retryAfter, undefined, "no invented retryAfter field")

  // If a future field appears in timing, report it only when it is actually present.
  writeFileSync(join(dir, "timing.jsonl"), JSON.stringify({
    t: new Date(now).toISOString(), status: 429, total_ms: 1,
    rawRiskCode: "ERR_RISK_429", retryAfter: 42,
  }) + "\n", "utf8")
  const withTiming = await plugin.tool.marvis_risk_status.execute({}, {})
  assert.equal(withTiming.timing.rawRiskCode, "ERR_RISK_429")
  assert.equal(withTiming.timing.retryAfter, 42)
})

// ---------------- R10-S3 wallet frozen conservatism ----------------

test("R10-S3: upstream avail=total-used with frozen>0 is reduced and flagged", async () => {
  const dir = tmpDir("wallet-frozen")
  writeAuth(dir, {
    "marvis#w1": { accountId: "W1", access: "TOKEN-1", metadata: { openid: "openidW1", guid: "gw1", loginType: "1" } },
  })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: { total_tokens: "100", used_tokens: "10", frozen_tokens: "5", avail_tokens: "90" } }),
  }))
  try {
    const plugin = await entry.MarvisToolsPlugin({}, {})
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const acc = out.accounts[0]
    assert.equal(acc.avail, 85, "pre-fix reported 90 (frozen not deducted)")
    assert.equal(acc.frozen, 5)
    assert.equal(acc.used, 10)
    assert.equal(acc.availSource, "derived_minus_frozen")
    assert.ok(typeof acc.assumption === "string" && acc.assumption.length > 0, "assumption must be stated")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("R10-S3: consistent avail (already net of frozen) stays as reported", async () => {
  const dir = tmpDir("wallet-consistent")
  writeAuth(dir, {
    "marvis#w2": { accountId: "W2", access: "TOKEN-2", metadata: { openid: "openidW2", guid: "gw2", loginType: "1" } },
  })
  const realFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: { total_tokens: "100", used_tokens: "10", frozen_tokens: "5", avail_tokens: "85" } }),
  }))
  try {
    const plugin = await entry.MarvisToolsPlugin({}, {})
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const acc = out.accounts[0]
    assert.equal(acc.avail, 85)
    assert.equal(acc.availSource, "reported")
    assert.equal(acc.assumption, undefined)
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---------------- R10-S4 probe declared-slot mapping ----------------

test("R10-S4: gateway/legacy-only slots have declared value or explicit reason", async () => {
  const dir = tmpDir("probe-slots")
  writeAuth(dir, {
    "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } },
  })
  const stub = stubMarvisDir()
  const fetchImpl = mockFetch(async () => jsonResponse({ model: "deepseek-v4-flash-202605", choices: [] }))
  const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, fetch: fetchImpl, relayProbe: false })
  for (const model of ["deepseek-v4-flash-external", "deepseek-v4-flash-202605", "hy3"]) {
    const out = await plugin.tool.marvis_probe.execute({ model, acknowledge: true, force: true }, { directory: dir })
    if (out.declared === null) {
      assert.ok(typeof out.declaredReason === "string" && out.declaredReason.length > 0, `${model}: declared=null needs a reason`)
    } else {
      assert.equal(typeof out.declared, "string")
      assert.ok(out.declared.length > 0, `${model}: declared must be a non-empty model id`)
    }
  }
  const flash = await plugin.tool.marvis_probe.execute({ model: "deepseek-v4-flash-external", acknowledge: true, force: true }, { directory: dir })
  assert.equal(flash.declared, "deepseek-v4-flash-202605", "gateway flash slot maps to its real served model")
  assert.equal(flash.ok, true)
})
