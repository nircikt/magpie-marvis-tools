// tests/tools-r9.test.mjs -- round 9 audit fix regressions (R9-B1/B3/B4/B5/B11 + R9-A3 mirror)
//
// Fully offline: fetch is always mocked, state/credentials are mkdtemp fixtures.
// No real upstream request is ever sent. Red->green self proof: on pre-fix HEAD
// d720781 the B1/B3/B4/B5/B11/A3 cases below must fail; after the fix all pass.
// The A3 mirror guard only READS the sibling magpie-marvis usage.mjs (finite
// source comparison); no provider repo file is ever modified.
// New comments/test names stay ASCII on purpose (encoding safety).

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, cpSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

import * as entry from "../index.mjs"
import * as accountsNS from "../src/accounts.mjs"
import * as riskNS from "../src/risk.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")
const MARVIS_ROOT = join(ROOT, "..", "magpie-marvis")

// Same offline posture as r5/r6: random uskey fallback + fake qimei, no DLL, no network.
const EMPTY_NATIVE = mkdtempSync(join(tmpdir(), "tmp-marvis-r9-native-"))
process.env.MARVIS_NATIVE_DIR = EMPTY_NATIVE
process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_QIMEI36 = "a".repeat(36)
process.env.MARVIS_USKEY_URL = ""
delete process.env.MARVIS_WS_MODE

const t0 = []
process.on("exit", () => {
  for (const d of [...t0, EMPTY_NATIVE]) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* already gone */ }
  }
})
function tmpDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `tmp-marvis-r9-${tag}-`))
  t0.push(d)
  return d
}
function writeAuth(dir, entries) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
}
function writeBreaker(dir, accounts) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "breaker-state.json"), JSON.stringify({ version: 2, accounts }), "utf8")
}
function mockFetch(handler) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init)
  }
  fn.calls = calls
  return fn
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
// Minimal marvis stub dir (probe e2e): context/protocol/directnet present.
function stubMarvisDir(tag) {
  const stub = tmpDir(`stub-${tag}`)
  mkdirSync(join(stub, "src", "marvis"), { recursive: true })
  writeFileSync(join(stub, "src", "context.mjs"),
    `export const BASE_V1="https://stub.example/v1";
     export const DISPLAY_BY_SLOT={"main-auto":"deepseek-v4-1-flash-261017"};
     export const expectedServedModel=()=>"deepseek-v4-1-flash-261017";
     export const canonicalModelId=(m)=>m;
     export const isWsOnlySlot=()=>false;`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "protocol.mjs"),
    `export const llmHeaders=async()=>({});`, "utf8")
  writeFileSync(join(stub, "src", "marvis", "directnet.mjs"),
    `export const directPost=async()=>{throw new Error('directPost must not be called')};`, "utf8")
  return stub
}
// Save/patch/restore env (undefined = delete).
async function withEnv(patch, fn) {
  const saved = {}
  for (const k of Object.keys(patch)) {
    saved[k] = process.env[k]
    if (patch[k] === undefined) delete process.env[k]
    else process.env[k] = patch[k]
  }
  try { return await fn() } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// ---------------- R9-B1 cooldownGuard global scope ----------------

test("R9-B1: cooldownGuard blocks open '*' bucket without reason when MARVIS_RISK_SCOPE=global", async () => {
  const dir = tmpDir("b1-guard")
  const now = Date.now()
  // openBreaker() never writes tripReason: failure-open global bucket has no reason.
  writeBreaker(dir, { "*": { consecutiveOpens: 1, openedAt: now - 60_000, failures: 9 } })
  await withEnv({ MARVIS_RISK_SCOPE: "global", MARVIS_RISK_COOLDOWN_MS: undefined }, async () => {
    const guard = riskNS.cooldownGuard({ nativeDir: dir }, "")
    assert.notEqual(guard, null, "global scope: open '*' bucket must block even without reason (pre-fix returned null)")
    assert.equal(guard.tripped, true)
    assert.ok(guard.retryAfterMs > 0, "cooldown remaining must be positive")
    assert.ok(typeof guard.reason === "string" && guard.reason.length > 0, "reason text must be non-empty")
    // consecutiveOpens=1 -> base*2 = 3_600_000 minus 60s elapsed
    assert.ok(Math.abs(guard.retryAfterMs - 3_540_000) < 5_000, `retryAfterMs ~3540000, got ${guard.retryAfterMs}`)
  })
  // Control: account scope keeps the stale self-heal (no-reason '*' residue -> closed -> no block).
  await withEnv({ MARVIS_RISK_SCOPE: undefined, MARVIS_RISK_COOLDOWN_MS: undefined }, async () => {
    assert.equal(riskNS.cooldownGuard({ nativeDir: dir }, ""), null, "account scope stale self-heal must stay unchanged")
  })
  // Control: with reason (consensus trip) both scopes block.
  const dir2 = tmpDir("b1-guard-reason")
  writeBreaker(dir2, { "*": { consecutiveOpens: 0, openedAt: now - 60_000, failures: 9, reason: "cross-account" } })
  await withEnv({ MARVIS_RISK_SCOPE: undefined, MARVIS_RISK_COOLDOWN_MS: undefined }, async () => {
    const g = riskNS.cooldownGuard({ nativeDir: dir2 }, "")
    assert.ok(g && g.tripped, "account scope: '*' open with reason still blocks")
  })
  await withEnv({ MARVIS_RISK_SCOPE: "global", MARVIS_RISK_COOLDOWN_MS: undefined }, async () => {
    const g = riskNS.cooldownGuard({ nativeDir: dir2 }, "")
    assert.ok(g && g.tripped, "global scope: '*' open with reason still blocks")
  })
})

test("R9-B1: marvis_probe e2e -- global-scope failure-open cooldown blocks the real request (force:true still passes)", async () => {
  const dir = tmpDir("b1-probe-auth")
  writeAuth(dir, { "marvis#p": { accountId: "Probe", access: "TOKEN-p", metadata: { openid: "openidP", guid: "gp", loginType: "1" } } })
  const stub = stubMarvisDir("b1-probe")
  const breakerDir = tmpDir("b1-probe-breaker")
  writeBreaker(breakerDir, { "*": { consecutiveOpens: 1, openedAt: Date.now() - 60_000, failures: 9 } })
  const fetchImpl = mockFetch(async () => jsonResponse({ model: "deepseek-v4-1-flash-261017", choices: [] }))
  await withEnv({ MARVIS_RISK_SCOPE: "global", MARVIS_RISK_COOLDOWN_MS: undefined }, async () => {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: stub, nativeDir: breakerDir, fetch: fetchImpl })
    const blocked = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true }, { directory: dir })
    assert.equal(blocked.blocked, "cooldown", "pre-fix: guard returned null and the probe fired upstream")
    assert.equal(blocked.code, "breaker_cooldown")
    assert.equal(blocked.ok, null)
    assert.ok(blocked.retryAfterMs > 0)
    assert.equal(fetchImpl.calls.length, 0, "blocked probe must send zero upstream requests")
    const forced = await plugin.tool.marvis_probe.execute({ model: "main-auto", acknowledge: true, force: true }, { directory: dir })
    assert.equal(forced.served, "deepseek-v4-1-flash-261017", "force:true bypasses the guard")
    assert.equal(forced.blocked, undefined)
    assert.equal(fetchImpl.calls.length, 1)
  })
})

// ---------------- R9-B3 expires strict finite ----------------

test("R9-B3: readMarvisRecords expires rejects array/bool/hex/exponent/object; valid ms/decimal-string/seconds kept", () => {
  const dir = tmpDir("b3-expires")
  const now = Date.now()
  writeAuth(dir, {
    "marvis#arr": { type: "oauth", key: "K1", expires: [now + 3600_000], metadata: { openid: "openidARR123456" } },
    "marvis#bool": { type: "oauth", key: "K2", expires: true, metadata: { openid: "openidBOOL12345" } },
    "marvis#hex": { type: "oauth", key: "K3", expires: "0x10", metadata: { openid: "openidHEX123456" } },
    "marvis#exp": { type: "oauth", key: "K4", expires: "1e12", metadata: { openid: "openidEXP123456" } },
    "marvis#neg": { type: "oauth", key: "K5", expires: -5, metadata: { openid: "openidNEG123456" } },
    "marvis#ws": { type: "oauth", key: "K6", expires: "   ", metadata: { openid: "openidWS1234567" } },
    "marvis#obj": { type: "oauth", key: "K7", expires: {}, metadata: { openid: "openidOBJ123456" } },
    "marvis#okms": { type: "oauth", key: "K8", expires: now + 3600_000, metadata: { openid: "openidOKMS12345" } },
    "marvis#okstr": { type: "oauth", key: "K9", expires: String(now + 3600_000), metadata: { openid: "openidOKSTR1234" } },
    "marvis#oksec": { type: "oauth", key: "K10", expires: 1893456000, metadata: { openid: "openidOKSEC1234" } },
  })
  const { list } = accountsNS.readMarvisRecords(dir)
  const byKey = Object.fromEntries(list.map((a) => [a.key, a]))
  for (const k of ["arr", "bool", "hex", "exp", "neg", "ws", "obj"]) {
    const a = byKey[`marvis#${k}`]
    assert.equal(a.expires, null, `${k}: invalid expires must be null (unknown), pre-fix coerced it`)
    assert.equal(a.expiresInSec, null, `${k}: expiresInSec must be null, not a fake negative countdown`)
  }
  assert.equal(byKey["marvis#okms"].expires, now + 3600_000, "valid large ms integer kept as-is")
  assert.ok(Math.abs(byKey["marvis#okms"].expiresInSec - 3600) <= 2)
  assert.equal(byKey["marvis#okstr"].expires, now + 3600_000, "plain decimal string accepted")
  assert.equal(byKey["marvis#oksec"].expires, 1893456000 * 1000, "seconds epoch (<1e11) legacy tolerance kept")
})

test("R9-B3: login_status -- expires:true must not fabricate an 'already expired' hint", async () => {
  const dir = tmpDir("b3-login")
  const now = Date.now()
  writeAuth(dir, {
    "marvis#bool": { type: "oauth", key: "K1", expires: true, metadata: { openid: "openidB3L123456" } },
    "marvis#past": { type: "oauth", key: "K2", expires: now - 1000, metadata: { openid: "openidB3P123456" } },
  })
  const plugin = await entry.MarvisToolsPlugin({}, {})
  const out = await plugin.tool.marvis_login_status.execute({}, { directory: dir })
  const bool = out.accounts.find((a) => a.key === "marvis#bool")
  const past = out.accounts.find((a) => a.key === "marvis#past")
  assert.equal(bool.expiresInSec, null, "pre-fix: Number(true)=1 -> 1000ms -> expiresInSec ~ -1.8e9")
  assert.ok(!bool.hints.some((h) => h.includes("\u5DF2\u8FC7\u671F")), "invalid expires must not produce an expired hint")
  // Control: a genuinely past expires still reports expired.
  assert.ok(past.expiresInSec <= 0)
  assert.ok(past.hints.some((h) => h.includes("\u5DF2\u8FC7\u671F")), "real past expires keeps the expired hint")
})

// ---------------- R9-B4 displayName fallback masking ----------------

test("R9-B4: readMarvisRecords bad slot without openid -- displayName = maskId(key minus prefix), never the full openid", () => {
  const dir = tmpDir("b4-mask")
  const longOpenid = "oX9vLongOpenid1234567890abcd"
  writeAuth(dir, {
    [`marvis#${longOpenid}`]: { type: "oauth", key: "K1", metadata: {} },
    "marvis#bad1": { type: "oauth", metadata: {} },
    "marvis#bad2": { type: "oauth", metadata: {} },
    "marvis#named": { type: "oauth", accountId: "Named", metadata: { openid: "openidNAMED12345" } },
    "marvis#masked": { type: "oauth", key: "K2", metadata: { openid: "openidMASKED123456" } },
  })
  const { list } = accountsNS.readMarvisRecords(dir)
  const byKey = Object.fromEntries(list.map((a) => [a.key, a]))
  const long = byKey[`marvis#${longOpenid}`]
  assert.ok(!long.displayName.includes(longOpenid), "full openid must not leak through the key fallback")
  assert.equal(long.displayName, accountsNS.maskId(longOpenid), "fallback must be maskId(key without marvis# prefix)")
  assert.equal(long.displayName, "oX9v\u2026abcd")
  assert.equal(byKey["marvis#bad1"].displayName, "bad1", "short suffix kept distinguishable")
  assert.equal(byKey["marvis#bad2"].displayName, "bad2")
  assert.notEqual(byKey["marvis#bad1"].displayName, byKey["marvis#bad2"].displayName)
  assert.equal(byKey["marvis#named"].displayName, "Named", "accountId priority unchanged")
  assert.equal(byKey["marvis#masked"].displayName, "open\u20263456", "openid present still uses maskId(openid)")
  // The raw storage `key` field stays by contract (r5 B9 / login_status locate slots by it);
  // R9-B4 scope is the displayName fallback: no displayName may carry the full openid.
  assert.ok(list.every((a) => !a.displayName.includes(longOpenid)), "openid plaintext must not appear in any displayName")
})

// ---------------- R9-B5 wallet success rows carry used ----------------

test("R9-B5: marvis_quota success rows include used -- used-only payload distinguishable from failure", async () => {
  const dir = tmpDir("b5-used")
  writeAuth(dir, {
    "marvis#u1": { accountId: "U1", access: "TOKEN-1", metadata: { openid: "openidU1" } },
    "marvis#u2": { accountId: "U2", access: "TOKEN-2", metadata: { openid: "openidU2" } },
    "marvis#u3": { accountId: "U3", access: "TOKEN-3", metadata: { openid: "openidU3" } },
    "marvis#u4": { accountId: "U4", access: "TOKEN-4", metadata: { openid: "openidU4" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    const data = n === 1 ? { used_tokens: "5" }
      : n === 2 ? { total_tokens: "100", used_tokens: "40", frozen_tokens: "1", avail_tokens: "59" }
      : n === 3 ? {}
      : { total_tokens: "100" }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const byName = Object.fromEntries(out.accounts.map((a) => [a.displayName, a]))
    // used-only: success row must expose used:5 so the agent can tell it from a failure.
    assert.deepEqual(byName.U1, { displayName: "U1", avail: null, total: null, frozen: null, used: 5 })
    assert.equal(byName.U1.error, undefined)
    assert.equal(byName.U1.code, undefined)
    assert.equal(byName.U2.used, 40, "full payload reports used as-is")
    assert.equal(byName.U2.avail, 59)
    assert.equal(byName.U2.total, 100)
    assert.equal(byName.U2.frozen, 1)
    assert.equal(byName.U3.code, "no_data", "empty data still classified no_data")
    assert.equal(byName.U4.used, null, "missing used -> explicit null, never fabricated 0")
    assert.equal(byName.U4.total, 100)
    assert.equal(byName.U4.avail, null, "no used -> no avail derivation")
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---------------- R9-A3 mirror: wallet finite rejects negatives ----------------

test("R9-A3: marvis_quota negative used/total/avail/frozen are invalid -- no negative numbers in output", async () => {
  const dir = tmpDir("a3-negative")
  writeAuth(dir, {
    "marvis#n1": { accountId: "N1", access: "TOKEN-1", metadata: { openid: "openidN1" } },
    "marvis#n2": { accountId: "N2", access: "TOKEN-2", metadata: { openid: "openidN2" } },
    "marvis#n3": { accountId: "N3", access: "TOKEN-3", metadata: { openid: "openidN3" } },
    "marvis#n4": { accountId: "N4", access: "TOKEN-4", metadata: { openid: "openidN4" } },
    "marvis#n5": { accountId: "N5", access: "TOKEN-5", metadata: { openid: "openidN5" } },
    "marvis#n6": { accountId: "N6", access: "TOKEN-6", metadata: { openid: "openidN6" } },
  })
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = mockFetch(async () => {
    n += 1
    const data = n === 1 ? { total_tokens: "100", used_tokens: "-5" }
      : n === 2 ? { total_tokens: "100", used_tokens: "5", avail_tokens: "-3" }
      : n === 3 ? { total_tokens: "-100", used_tokens: "5" }
      : n === 4 ? { total_tokens: "100", used_tokens: "5", frozen_tokens: "-1" }
      : n === 5 ? { total_tokens: "100", used_tokens: -7 }
      : { total_tokens: "100", used_tokens: "0", avail_tokens: "100", frozen_tokens: "0" }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) }
  })
  try {
    const plugin = await entry.MarvisToolsPlugin({}, { marvisDir: MARVIS_ROOT })
    const out = await plugin.tool.marvis_quota.execute({}, { directory: dir })
    const byName = Object.fromEntries(out.accounts.map((a) => [a.displayName, a]))
    // negative used: not a valid report -> no derivation from it (pre-fix avail=105)
    assert.equal(byName.N1.avail, null, "negative used must not inflate avail to 105")
    assert.equal(byName.N1.total, 100)
    assert.equal(byName.N1.used, null)
    // negative explicit avail: rejected -> fallback Math.max(0,total-used)=95 (pre-fix -3)
    assert.equal(byName.N2.avail, 95, "negative avail_tokens rejected, fallback 100-5")
    // negative total: invalid -> null (pre-fix -100)
    assert.equal(byName.N3.total, null)
    assert.equal(byName.N3.avail, null)
    // negative frozen: invalid -> null (pre-fix -1)
    assert.equal(byName.N4.frozen, null)
    // numeric negative used behaves like the string form
    assert.equal(byName.N5.avail, null)
    assert.equal(byName.N5.used, null)
    // control: legitimate zeros survive
    assert.equal(byName.N6.used, 0)
    assert.equal(byName.N6.avail, 100)
    assert.equal(byName.N6.frozen, 0)
    assert.ok(!/"(?:avail|total|frozen|used)":-\d/.test(JSON.stringify(out)), "no negative wallet number may appear in output")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("R9-A3 mirror: wallet.mjs finite source matches provider usage.mjs finite (comment-stripped, line-normalized)", () => {
  const providerFile = join(MARVIS_ROOT, "src", "hooks", "usage.mjs")
  assert.ok(existsSync(providerFile), "sibling magpie-marvis missing -- mirror guard must not silently skip (R7-S2)")
  function finiteBody(file) {
    const src = readFileSync(file, "utf8")
    const m = /const finite = \(v\) => \{([\s\S]*?)\n\s*\}/.exec(src)
    assert.ok(m, `finite arrow function not found in ${file}`)
    return m[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).join("\n")
  }
  const provider = finiteBody(providerFile)
  const tools = finiteBody(join(ROOT, "src", "wallet.mjs"))
  assert.equal(tools, provider, "tools wallet finite must be identical to provider usage.mjs finite (R9-A3: reject negatives)")
})

// ---------------- R9-B11 check.mjs tokenRe JWT / 1_ refresh ----------------

test("R9-B11: check.mjs flags planted JWT and 1_ refresh in src; clean copy still passes", () => {
  function copyRepo(tag) {
    const copy = tmpDir(`b11-${tag}`)
    cpSync(ROOT, copy, {
      recursive: true,
      filter: (s) => !s.split(sep).includes(".git") && !s.split(sep).includes("node_modules"),
    })
    return copy
  }
  function runCheck(copy) {
    const r = spawnSync(process.execPath, [join(copy, "scripts", "check.mjs")], {
      cwd: copy, encoding: "utf8", timeout: 120_000,
    })
    assert.equal(r.error, undefined, `check spawn failed: ${r.error}`)
    return r
  }
  // Synthetic fixtures only (never real credentials).
  const jwt = ["eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9", "A".repeat(32), "B".repeat(32)].join(".")
  const refresh = "1_" + "r".repeat(64)

  const clean = copyRepo("clean")
  const cleanRun = runCheck(clean)
  assert.equal(cleanRun.status, 0, `clean source must pass check:\n${cleanRun.stdout}\n${cleanRun.stderr}`)

  const jwtCopy = copyRepo("jwt")
  appendFileSync(join(jwtCopy, "src", "risk.mjs"), `\n// planted fixture: ${jwt}\n`, "utf8")
  const jwtRun = runCheck(jwtCopy)
  assert.notEqual(jwtRun.status, 0, "planted typ-first JWT must fail check (pre-fix tokenRe let it pass)")
  assert.ok(jwtRun.stdout.includes("token"), `failure line must name the token check:\n${jwtRun.stdout}`)

  const refCopy = copyRepo("refresh")
  appendFileSync(join(refCopy, "src", "risk.mjs"), `\n// planted fixture: ${refresh}\n`, "utf8")
  const refRun = runCheck(refCopy)
  assert.notEqual(refRun.status, 0, "planted 1_ refresh must fail check (pre-fix tokenRe let it pass)")
  assert.ok(refRun.stdout.includes("token"), `failure line must name the token check:\n${refRun.stdout}`)
})