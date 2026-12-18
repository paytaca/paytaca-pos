import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { provisioningAuthenticationError, provisioningErrorMessage, provisioningTagFromNfcEvent, validateProvisioningTag } from '../src/card/provisioning.js'

const require = createRequire(import.meta.url)
const { parse, compileScript, compileTemplate } = require('@vue/compiler-sfc')
const { descriptor } = parse(readFileSync(new URL('../src/pages/CardCheck.vue', import.meta.url), 'utf8'))
const compiled = compileScript(descriptor, { id: 'card-check' })
const source = compiled.content.replace(/^import .*$/gm, '').replace('export default', 'const component =') + '\ncomponent'
const pk = '02' + '11'.repeat(32)
const card = { string: () => ({ messages: [{ records: [
  { type: 'U', payload: `https://card.example/?e=${'aa'.repeat(16)}&c=${'bb'.repeat(8)}` },
  { type: 'T', payload: `${pk}:${'22'.repeat(32)}` },
] }] }) }
const passed = { valid: true, checks: { card_proof_valid: true,
  ndef_contract: { status: 'confirmed' }, ownership_tokens: { status: 'confirmed', set: true },
  linking_token: { status: 'missing' } } }

function screen({ authenticate = async () => {}, post = async () => ({ data: passed }) } = {}) {
  let listener
  let cancels = 0
  const unmount = []
  const leave = []
  const component = runInNewContext(source, {
    ref: value => ({ value }), computed: getter => ({ get value() { return getter() } }),
    onBeforeUnmount: fn => unmount.push(fn), onBeforeRouteLeave: fn => leave.push(fn),
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
    NFC: {
      isSupported: async () => ({ supported: true }), startScan: async () => {},
      cancelScan: async () => { cancels++ },
      onRead: fn => { listener = fn; return () => { listener = null } },
      onError: () => () => {},
    },
    MainHeader: {}, useWalletStore: () => ({ nfcPaymentsEnabled: true, isLinked: true, isDeviceValid: true }),
    backend: { post }, loadCardMerchantUser: authenticate,
    provisioningAuthenticationError, provisioningErrorMessage, provisioningTagFromNfcEvent, validateProvisioningTag, AbortController,
  })
  const state = component.setup({}, { expose() {} })
  return { state, read: () => listener, unmount: () => unmount.forEach(fn => fn()),
    leave: () => leave.forEach(fn => fn()), cancels: () => cancels }
}

describe('card-check screen NFC lifecycle', () => {
  it('clears the previous card and submits fresh V1/V2 metadata and proofs on separate taps', async () => {
    const requests = []
    const rejected = { valid: false, checks: {
      card_proof_valid: true,
      ndef_contract: { status: 'mismatch', reason: 'ndef_contract_mismatch' },
    } }
    const ui = screen({ post: async (path, payload) => {
      requests.push({ path, payload })
      return { data: requests.length === 1 ? passed : rejected }
    } })
    await ui.state.startCheck()
    await ui.read()(card)
    assert.equal(ui.state.result.value.valid, true)
    assert.equal(ui.state.cardMetadata.value.versionSource, 'legacy-default')
    const oldListener = ui.read()
    await ui.state.startCheck()
    assert.equal(ui.state.result.value, null)
    assert.equal(ui.state.cardMetadata.value, null)
    assert.equal(oldListener, null)
    const v2 = { string: () => ({ messages: [{ records: [
      { type: 'U', payload: `https://card.example/?e=${'cc'.repeat(16)}&c=${'dd'.repeat(8)}` },
      { type: 'T', payload: `${pk}:${'33'.repeat(32)}:2` },
    ] }] }) }
    await ui.read()(v2)
    assert.deepEqual(requests.map(({ payload }) => payload.version), [1, 2])
    assert.notEqual(requests[0].payload.category, requests[1].payload.category)
    assert.notEqual(requests[0].payload.picc_data, requests[1].payload.picc_data)
    assert.notEqual(requests[0].payload.cmac, requests[1].payload.cmac)
    assert.equal(ui.state.cardMetadata.value.versionField, '2')
    assert.equal(ui.state.cardMetadata.value.version, requests[1].payload.version)
    assert.equal(ui.state.result.value.valid, false)
    assert.equal(ui.state.contractMismatch.value, true)
    assert.equal(requests.length, 2, 'failed validation must not retry or activate a card')
    await ui.state.startCheck()
    assert.equal(ui.state.result.value, null)
    assert.equal(ui.state.cardMetadata.value, null)
    assert.equal(ui.state.contractMismatch.value, false)
    await ui.read()({ string: () => ({ messages: [{ records: [] }] }) })
    assert.equal(requests.length, 2, 'missing metadata must not reuse a prior card')
    assert.equal(ui.state.result.value, null)
    assert.equal(ui.state.cardMetadata.value, null)
    assert.ok(ui.state.errorMessage.value)
  })
  it('requires credential verification before opening the scanner', async () => {
    let verifyRequested = false
    const ui = screen({ authenticate: async options => {
      verifyRequested = options.verifyCredentials === true
      throw new Error('No private key WIF found for current wallet')
    } })
    await ui.state.startCheck()
    assert.equal(verifyRequested, true)
    assert.equal(ui.read(), undefined)
    assert.match(ui.state.errorMessage.value, /missing its NFC setup key/)
  })
  it('compiles the actual Vue template', () => {
    const template = compileTemplate({ source: descriptor.template.content, filename: 'CardCheck.vue',
      id: 'card-check', compilerOptions: { bindingMetadata: compiled.bindings } })
    assert.deepEqual(template.errors, [])
  })

  it('submits only one request per tap and stops its scanner before validation', async () => {
    let requests = 0
    let resolvePost
    const ui = screen({ post: async () => {
      requests++
      assert.equal(ui.read(), null)
      return new Promise(resolve => { resolvePost = resolve })
    } })
    await ui.state.startCheck()
    const callback = ui.read()
    const first = callback(card)
    await callback(card)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests, 1)
    resolvePost({ data: passed })
    await first
    assert.equal(ui.state.result.value.valid, true)
    assert.equal(ui.cancels(), 1)
    ui.unmount()
    assert.equal(ui.cancels(), 1, 'cleanup must not cancel a scanner belonging to the next page')
  })

  it('does not install a scanner after navigation during authentication', async () => {
    let finishAuth
    const ui = screen({ authenticate: () => new Promise(resolve => { finishAuth = resolve }) })
    const pending = ui.state.startCheck()
    await new Promise(resolve => setImmediate(resolve))
    ui.leave()
    finishAuth()
    await pending
    assert.equal(ui.read(), undefined)
  })

  it('ignores callbacks from canceled scans', async () => {
    let requests = 0
    const ui = screen({ post: async () => { requests++; return { data: passed } } })
    await ui.state.startCheck()
    const stale = ui.read()
    await ui.state.cancelScan()
    await stale(card)
    assert.equal(requests, 0)
    assert.equal(ui.state.result.value, null)
  })

  it('aborts requests and ignores late responses after leaving', async () => {
    let resolvePost
    let signal
    const ui = screen({ post: async (_path, _payload, options) => {
      signal = options.signal
      return new Promise(resolve => { resolvePost = resolve })
    } })
    await ui.state.startCheck()
    const pending = ui.read()(card)
    await new Promise(resolve => setImmediate(resolve))
    ui.leave()
    assert.equal(signal.aborted, true)
    resolvePost({ data: passed })
    await pending
    assert.equal(ui.state.result.value, null)
    assert.equal(ui.cancels(), 1)
  })
})
