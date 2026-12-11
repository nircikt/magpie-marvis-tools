// R13: real imports, fixture-only provider modules, mock fetch, no upstream.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MarvisToolsPlugin } from '../index.mjs'
import { bizCodeOf, finiteNum } from '../src/envelope.mjs'
import { readMarvisAccounts, readMarvisRecords } from '../src/accounts.mjs'

const root = mkdtempSync(join(tmpdir(), 'tmp-marvis-r13-'))
const nativeDir = join(root, 'native')
mkdirSync(nativeDir)
let serial = 0
const hooksKey = '__marvis_r13_hooks'
const oldHooks = globalThis[hooksKey]
after(() => {
  if (oldHooks === undefined) delete globalThis[hooksKey]
  else globalThis[hooksKey] = oldHooks
  const candidates = [root].filter(existsSync)
  assert.equal(candidates.length, 1)
  rmSync(root, { recursive: true, force: true })
  assert.equal(existsSync(root), false)
})
function fixture({ sign, wallet } = {}) {
  const dir = join(root, String(++serial))
  const marvisDir = join(dir, 'provider')
  mkdirSync(join(marvisDir, 'src', 'marvis'), { recursive: true })
  writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({
    'marvis#fixture': { type: 'oauth', key: 'fixture-token', metadata: { openid: 'fixture-openid', guid: 'fixture-guid' }, accountId: 'fixture' },
  }))
  writeFileSync(join(marvisDir, 'src', 'context.mjs'), `export const BASE='https://fixture.invalid';
export const BASE_V1=BASE+'/v1'; export const DISPLAY_BY_SLOT={'main-auto':'fixture-model'};
export const expectedServedModel=s=>DISPLAY_BY_SLOT[s]??s; export const canonicalModelId=s=>s;
export const isWsOnlySlot=()=>false;`)
  writeFileSync(join(marvisDir, 'src', 'marvis', 'protocol.mjs'), `export const llmHeaders=async()=>{await globalThis.${hooksKey}.sign?.();return {}};
export const businessHeaders=()=>({});`)
  writeFileSync(join(marvisDir, 'src', 'marvis', 'directnet.mjs'), `export const directPost=()=>{throw Error('real request forbidden')};
export const directFetch=(...a)=>globalThis.${hooksKey}.wallet(...a);`)
  globalThis[hooksKey] = { sign, wallet: wallet ?? (() => { throw Error('real request forbidden') }) }
  return { dir, options: { marvisDir, nativeDir, relayProbe: false } }
}
async function plugin(f, fetch) { return MarvisToolsPlugin({}, { ...f.options, fetch }) }
const args = { model: 'main-auto', acknowledge: true }
function streamResponse(chunks) {
  let i = 0
  let cancelled = 0
  return { response: { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }), body: {
    getReader: () => ({ read: async () => i < chunks.length ? { done: false, value: new TextEncoder().encode(chunks[i++]) } : { done: true }, cancel: async () => { cancelled++ } }),
  } }, get reads() { return i }, get cancelled() { return cancelled } }
}
async function probe(f, response) { return (await plugin(f, async () => response)).tool.marvis_probe.execute(args, { directory: f.dir }) }

test('R13-T1: fragmented SSE waits for the complete JSON frame before model success', async () => {
  const f = fixture()
  for (const tail of [',"code":4100404}', ',"error":{"message":"blocked"}}']) {
    const s = streamResponse(['data: {"model":"fixture-model"', tail + '\n\n'])
    const out = await probe(f, s.response)
    assert.equal(out.served, null, JSON.stringify(out))
    assert.equal(out.ok, false)
    assert.equal(s.reads, 2)
    assert.equal(s.cancelled, 1)
  }
})
test('R13-T2: SSE choices array does not exempt a failure code; JSON is identical', async () => {
  const f = fixture()
  for (const code of [4100404, [0]]) {
    const obj = { model: 'fixture-model', choices: [], code }
    const s = streamResponse(['data: ' + JSON.stringify(obj) + '\n\n'])
    const a = await probe(f, s.response)
    const b = await probe(f, new Response(JSON.stringify(obj), { headers: { 'content-type': 'application/json' } }))
    assert.equal(a.served, null, JSON.stringify(a))
    assert.equal(a.code, b.code)
  }
})
test('R13-T3: a fake model in SSE comments or nested error is never evidence', async () => {
  const f = fixture()
  for (const chunks of [[ ': {"model":"fixture-model"}\n\n' ], ['data: {"error":{"model":"fixture-model"},"choices":[]}\n\n']]) {
    const s = streamResponse(chunks)
    const out = await probe(f, s.response)
    assert.equal(out.served, null, JSON.stringify(out))
  }
})
test('R13-T4: abort during async signing starts no fetch', async () => {
  const ctl = new AbortController()
  const f = fixture({ sign: () => ctl.abort() })
  let calls = 0
  const p = await plugin(f, async () => { calls++; return new Response('{"model":"fixture-model"}') })
  const out = await p.tool.marvis_probe.execute(args, { directory: f.dir, abort: ctl.signal })
  assert.equal(calls, 0)
  assert.equal(out.code, 'aborted')
})
test('R13-T5: late abort after mock fetch resolves is preserved, not success', async () => {
  const ctl = new AbortController()
  const f = fixture()
  const p = await plugin(f, async () => { ctl.abort(); return new Response('{"model":"fixture-model"}', { headers: { 'content-type': 'application/json' } }) })
  const out = await p.tool.marvis_probe.execute(args, { directory: f.dir, abort: ctl.signal })
  assert.equal(out.served, null)
  assert.equal(out.code, 'aborted')
})
test('R13-T6: wallet late host cancellation returns pending, not a success row', async () => {
  const ctl = new AbortController()
  const f = fixture({ wallet: async () => ({ ok: true, status: 200, text: async () => { ctl.abort(); return '{"data":{"avail_tokens":100}}' } }) })
  const p = await plugin(f)
  const out = await p.tool.marvis_quota.execute({}, { directory: f.dir, abort: ctl.signal })
  assert.equal(out.count, 0)
  assert.equal(out.cancelled, true)
  assert.deepEqual(out.pending, ['fixture'])
})
test('R13-T7: wallet directFetch AbortError caused by deadline reports timeout', async () => {
  const timeout = AbortSignal.timeout
  AbortSignal.timeout = () => AbortSignal.abort(new DOMException('deadline', 'TimeoutError'))
  try {
    const f = fixture({ wallet: async () => { throw new DOMException('aborted', 'AbortError') } })
    const out = await (await plugin(f)).tool.marvis_quota.execute({}, { directory: f.dir })
    assert.equal(out.accounts[0].code, 'timeout')
  } finally { AbortSignal.timeout = timeout }
})
test('R13-T8: invalid model/account/force types fail before a mock request', async () => {
  const f = fixture()
  let calls = 0
  const p = await plugin(f, async () => { calls++; return new Response('{"model":"fixture-model"}') })
  for (const bad of [{ ...args, model: ['main-auto'] }, { ...args, model: 123 }, { ...args, account: [] }, { ...args, force: 'true' }]) {
    await assert.rejects(p.tool.marvis_probe.execute(bad, { directory: f.dir }), e => e.status === 400)
  }
  await assert.rejects(p.tool.marvis_quota.execute({ account: [] }, { directory: f.dir }), e => e.status === 400)
  assert.equal(calls, 0)
})
test('R13-T9: invalid risk limits never coerce true/[1] into one sample', async () => {
  const f = fixture()
  writeFileSync(join(nativeDir, 'timing.jsonl'), [1, 2, 3].map(t => JSON.stringify({ t, status: 200, total_ms: t })).join('\n') + '\n')
  const p = await plugin(f)
  for (const limit of [true, [1], {}, '0x1']) {
    const out = await p.tool.marvis_risk_status.execute({ limit })
    assert.equal(out.timing.sampled, 3)
  }
})
test('R13-T10: valid fragmented frame, empty error, strict numeric and legacy account remain valid', async () => {
  const f = fixture()
  const s = streamResponse(['data: {"model":"fixture-', 'model","code":"200","error":null,"choices":[]}\n\n'])
  assert.equal((await probe(f, s.response)).ok, true)
  assert.equal(s.cancelled, 1)
  assert.equal(bizCodeOf({ code: ' 200 ' }), null)
  assert.equal(finiteNum(false), null)
  assert.equal(readMarvisAccounts(f.dir).list.length, 1)
  assert.equal(readMarvisRecords(f.dir).list[0].usable, true)
})
