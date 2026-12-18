import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseProvisioningTag, validateProvisioningTag, provisioningErrorMessage, provisioningTagFromNfcEvent } from '../src/card/provisioning.js'

const pk = '02' + '11'.repeat(32)
const category = '22'.repeat(32)
const proof = 'ab'.repeat(16)
const cmac = 'cd'.repeat(8)
const tag = (url = `https://card.example/?e=${proof}&c=${cmac}`, text = `${pk}:${category}`) => ({
  records: [{ type: 'uri', payload: url }, { type: 'text', payload: text }],
})
const goodResult = () => ({ valid: true, recommended_for_distribution: true, checks: {
  card_proof_valid: true,
  ndef_contract: { status: 'confirmed' },
  ownership_tokens: { status: 'confirmed', set: false },
  linking_token: { status: 'present' },
} })

describe('POS card provisioning checks', () => {
  it('posts numeric 1 and 2 from explicit V1/V2 NDEF metadata without overrides', async () => {
    for (const version of [1, 2]) {
      let sent
      let diagnostic
      const url = `https://card.example/?e=${proof}&c=${cmac}&version=${version === 1 ? 2 : 1}`
      const freshTag = tag(url, `${pk}:${category}:${version}`)
      // Neither URL version hints nor unrelated cached fields are authoritative.
      freshTag.version = version === 1 ? 2 : 1
      freshTag.contract = { version: version === 1 ? 'v2' : 'v1' }
      await validateProvisioningTag(freshTag, {
        authenticate: async () => {},
        post: async (_path, payload) => { sent = payload; return { data: goodResult() } },
        onMetadata: metadata => { diagnostic = metadata },
      })
      assert.equal(sent.version, version)
      assert.equal(typeof sent.version, 'number')
      assert.equal(diagnostic.version, sent.version)
      assert.equal(diagnostic.versionField, String(version))
      assert.equal(diagnostic.versionSource, 'explicit')
      assert.equal(diagnostic.contractRecord, `${pk}:${category}:${version}`)
      assert.ok(!JSON.stringify(diagnostic).includes(proof))
      assert.ok(!JSON.stringify(diagnostic).includes(cmac))
      assert.ok(!('picc_data' in diagnostic) && !('cmac' in diagnostic))
    }
  })

  it('reports the legacy default when version is absent and never guesses V2 from a category', async () => {
    let sent
    let diagnostic
    await validateProvisioningTag(tag(), {
      authenticate: async () => {},
      post: async (_path, payload) => {
        sent = payload
        return { data: { valid: false, checks: {
          card_proof_valid: true, ndef_contract: { status: 'mismatch' },
        } } }
      },
      onMetadata: metadata => { diagnostic = metadata },
    })
    assert.equal(sent.version, 1)
    assert.equal(diagnostic.versionField, null)
    assert.equal(diagnostic.versionSource, 'legacy-default')
  })

  it('preserves native decoded text and rejects missing or ambiguous NDEF messages', () => {
    const native = { string: () => ({ messages: [{ records: [
      { type: 'U', payload: `https://card.example/?e=${proof}&c=${cmac}` },
      { type: 'T', payload: `${pk}:${category}:2` },
    ] }] }) }
    assert.equal(parseProvisioningTag(provisioningTagFromNfcEvent(native)).version, 2)
    for (const messages of [undefined, [], [{ records: [] }, { records: [] }]]) {
      assert.throws(() => provisioningTagFromNfcEvent({ string: () => ({ messages }) }), /NDEF message/)
    }
    for (const suffix of [':v2', ':', ':0', ':2:1']) {
      assert.throws(() => parseProvisioningTag(tag(undefined, `${pk}:${category}${suffix}`)), /contract record is invalid/)
    }
  })
  it('extracts proof and versionless V1 NDEF parameters without forwarding the UID or tag URL', () => {
    assert.deepEqual(parseProvisioningTag({ ...tag(), uid: 'not-proof' }), {
      picc_data: proof.toUpperCase(), cmac: cmac.toUpperCase(),
      backend_pk: pk, category, version: 1,
    })
    assert.equal(parseProvisioningTag(tag(undefined, `${pk}:${category}:2`)).version, 2)
  })

  it('rejects missing, ambiguous and malformed records/proofs locally', () => {
    const invalid = [
      {}, { uid: 'AABBCCDDEEFF00' }, { records: [] },
      { records: [...tag().records, tag().records[0]] },
      { records: [tag().records[0], tag().records[0]] },
      tag('not a URL'), tag('javascript:alert(1)'),
      tag(`https://card.example/?e=${proof}`),
      tag(`https://card.example/?e=${proof}&e=${proof}&c=${cmac}`),
      tag(`https://card.example/?e=${proof}&C=${cmac}&c=${cmac}`),
      tag('https://card.example/?e=hello&c=world'),
      tag(undefined, 'invalid-contract'), tag(undefined, `${pk}:${category}:3`),
    ]
    for (const value of invalid) assert.throws(() => parseProvisioningTag(value))
  })

  it('accepts uppercase URL parameter names and normalizes CMAC for the backend', () => {
    assert.equal(parseProvisioningTag(tag(`https://card.example/?E=${proof}&C=${cmac}`)).cmac, cmac.toUpperCase())
  })

  it('authenticates and posts once to the configured endpoint, never to the card URL', async () => {
    const calls = []
    const controller = new AbortController()
    const result = await validateProvisioningTag(tag('https://untrusted.example/?e=' + proof + '&c=' + cmac), {
      authenticate: async () => calls.push('auth'),
      post: async (path, payload, options) => {
        calls.push(path)
        assert.equal(payload.picc_data, proof.toUpperCase())
        assert.equal(options.signal, controller.signal)
        return { data: goodResult() }
      },
      signal: controller.signal,
    })
    assert.deepEqual(calls, ['auth', '/cards/validate-provisioning/'])
    assert.equal(result.valid, true)
  })

  it('does not submit invalid tags, retry consumed proofs, or post after authentication fails', async () => {
    let posts = 0
    const post = async () => { posts++; throw new Error('timeout') }
    await assert.rejects(validateProvisioningTag({}, { authenticate: async () => {}, post }))
    assert.equal(posts, 0)
    await assert.rejects(validateProvisioningTag(tag(), { authenticate: async () => { throw new Error('auth') }, post }))
    assert.equal(posts, 0)
    await assert.rejects(validateProvisioningTag(tag(), { authenticate: async () => {}, post }))
    assert.equal(posts, 1)
  })

  it('fails closed on missing proof or chain checks even if the server says valid', async () => {
    for (const change of [
      checks => { checks.card_proof_valid = false },
      checks => { delete checks.ndef_contract },
      checks => { checks.ownership_tokens.status = 'error' },
      checks => { checks.linking_token.status = 'missing' },
    ]) {
      const data = goodResult()
      change(data.checks)
      const result = await validateProvisioningTag(tag(), {
        authenticate: async () => {}, post: async () => ({ data }),
      })
      assert.equal(result.valid, false)
    }
    await assert.rejects(validateProvisioningTag(tag(), {
      authenticate: async () => {}, post: async () => ({ data: { valid: true } }),
    }), /incomplete/)
  })

  it('allows claimed cards without linking tokens and keeps revision recommendations separate', async () => {
    const data = goodResult()
    data.checks.ownership_tokens.set = true
    data.checks.linking_token.status = 'missing'
    data.recommended_for_distribution = false
    const result = await validateProvisioningTag(tag(), {
      authenticate: async () => {}, post: async () => ({ data }),
    })
    assert.equal(result.valid, true)
    assert.equal(result.recommended_for_distribution, false)
  })

  it('does not show raw HTTP error details, credentials or NFC proof', () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      const message = provisioningErrorMessage({ response: { status, data: { error: 'sensitive-payload' } } })
      assert.ok(message)
      assert.ok(!message.includes('sensitive-payload'))
    }
    assert.match(provisioningErrorMessage({ response: { status: 404 } }), /not available/)
    assert.match(provisioningErrorMessage({ code: 'ECONNABORTED' }), /connection/)
  })
})
