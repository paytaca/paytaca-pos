import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isCardAuthenticationError } from '../src/card/errors.js'

// Exercise the production login/session flow with only its native storage,
// signer, HTTP, socket, and configuration imports replaced. No live keys/API.
const source = readFileSync(new URL('../src/card/user.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replaceAll('export ', '')
  .replace("await import('./socket.js')", '({ cardSocket: globalThis.cardSocket })') +
  '\n({ loadCardMerchantUser, getAuthToken })'

function session({ token = null, serverAuthenticated = true, rejectFirstCredentials = false,
  persist = true, loginToken = 'test-session', missingKey = false } = {}) {
  let stored = token ? { token } : null
  let validations = 0
  let logins = 0
  const calls = []
  const wallet = { authPublicKey: 'outdated-public-key', setAuthPublicKey(key) { this.authPublicKey = key } }
  const api = runInNewContext(source, {
    SecureStoragePlugin: { get: async () => ({ value: missingKey ? null : 'test-only-wif' }) },
    useWalletStore: () => wallet,
    CARD_API_BASE_URL: 'https://test.example/api',
    createCardAuthStorage: () => ({
      getSession: async () => stored,
      getToken: async () => stored?.token ?? null,
      save: async value => { if (persist) stored = value },
      clear: async () => { stored = null },
    }),
    loadSignerFromWIF: () => ({ keypair: () => ({ publicKey: 'derived-public-key' }), signMessage: () => 'test-signature' }),
    getPublicKeyFromPrivate: () => 'derived-public-key',
    isCardAuthenticationError,
    cardSocket: { refreshAuthentication: async () => {} },
    console: { error() {}, warn() {}, log() {} },
    backend: {
      get: async path => {
        calls.push(path)
        if (path.endsWith('/verify-credentials/')) {
          validations++
          if (!stored?.token || (rejectFirstCredentials && validations === 1)) {
            throw { response: { status: 403 } }
          }
          return { data: { valid: true } }
        }
        return { data: { public_key: 'derived-public-key', ref_id: 1, is_authenticated: serverAuthenticated } }
      },
      post: async path => {
        calls.push(path)
        if (path.endsWith('/challenge/')) return { data: { challenge: 'test-challenge' } }
        if (path.endsWith('/verify/')) { logins++; return { data: { token: loginToken } } }
        throw new Error('Unexpected transaction request')
      },
    },
  })
  return { api, wallet, calls, logins: () => logins, validations: () => validations }
}

describe('card session recovery after reinstall', () => {
  it('logs in when the server has a session but this phone has no token', async () => {
    const state = session()
    await state.api.loadCardMerchantUser({ verifyCredentials: true })
    assert.equal(state.logins(), 1)
    assert.equal(await state.api.getAuthToken(), 'test-session')
    assert.equal(state.validations(), 1)
    assert.equal(state.wallet.authPublicKey, 'derived-public-key')
    assert.ok(state.calls.indexOf('/auth/merchant/verify/') < state.calls.indexOf('/auth/merchant/verify-credentials/'))
  })

  it('keeps a valid local session without rotating its token', async () => {
    const state = session({ token: 'existing-session' })
    await state.api.loadCardMerchantUser({ verifyCredentials: true })
    assert.equal(state.logins(), 0)
    assert.equal(state.validations(), 1)
    assert.equal(state.wallet.authPublicKey, 'derived-public-key')
  })

  it('recovers once from rejected credentials before a tap is captured', async () => {
    const state = session({ token: 'expired-session', rejectFirstCredentials: true })
    await state.api.loadCardMerchantUser({ verifyCredentials: true })
    assert.equal(state.logins(), 1)
    assert.equal(state.validations(), 2)
  })

  it('does not add a credential-check round trip to the payment preparation path', async () => {
    const state = session({ token: 'existing-session' })
    await state.api.loadCardMerchantUser()
    assert.equal(state.validations(), 0)
    assert.equal(state.logins(), 0)
  })

  it('fails if login returns no token or secure storage does not retain it', async () => {
    for (const options of [{ loginToken: null }, { persist: false }]) {
      const state = session(options)
      await assert.rejects(state.api.loadCardMerchantUser({ verifyCredentials: true }), /token|saved/)
      assert.equal(state.validations(), 0)
      assert.equal(await state.api.getAuthToken(), null)
    }
  })

  it('does not make network requests when the setup key itself is missing', async () => {
    const state = session({ missingKey: true })
    await assert.rejects(state.api.loadCardMerchantUser({ verifyCredentials: true }), /No private key/)
    assert.equal(state.calls.length, 0)
  })
})

const backendSource = readFileSync(new URL('../src/card/backend.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replaceAll('export ', '')

function interceptor(token) {
  let handler
  runInNewContext(backendSource, {
    axios: { create: () => ({ interceptors: { request: { use: fn => { handler = fn } } } }) },
    CARD_API_BASE_URL: 'https://test.example/api',
    process: { env: { NODE_ENV: 'test' } },
    useWalletStore: () => ({ authPublicKey: 'test-public-key' }),
    getAuthToken: async () => token,
  })
  return handler
}

describe('protected card-check request headers', () => {
  it('attaches both the token and public key', async () => {
    const config = await interceptor('test-session')({ requireAuthentication: true })
    assert.equal(config.headers.Authorization, 'Token test-session')
    assert.equal(config.headers['public-key'], 'test-public-key')
  })

  it('blocks the validation request locally if its token disappears after preparation', async () => {
    await assert.rejects(interceptor(null)({ requireAuthentication: true }), /session is missing/)
    const publicRequest = await interceptor(null)({ authorize: false })
    assert.equal(publicRequest.headers, undefined)
  })
})
