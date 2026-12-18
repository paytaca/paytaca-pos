import { parseContractParams } from './contract/version.js'

export const CARD_PROVISIONING_PATH = '/cards/validate-provisioning/'

// Only send the proof and public contract parameters to our configured backend.
// Never navigate to or fetch a URL supplied by a tag.
function readProvisioningTag(tag) {
  const records = tag?.records
  if (!Array.isArray(records) || records.length !== 2) {
    throw new Error('The card must contain one URL record and one contract record.')
  }
  const uri = records.find(record => record?.type === 'uri')
  const text = records.find(record => record?.type === 'text')
  if (!uri || !text) throw new Error('The card is missing its URL or contract record.')
  let url
  try {
    url = new URL(uri.payload)
  } catch {
    throw new Error('The card URL is invalid.')
  }
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('The card URL is invalid.')
  function proofParameter(name, length) {
    const values = [...url.searchParams.entries()]
      .filter(([key]) => key.toLowerCase() === name).map(([, value]) => value)
    if (values.length !== 1 || !new RegExp(`^[a-f0-9]{${length}}$`, 'i').test(values[0])) {
      throw new Error('The card URL has missing or invalid security data. Tap the card again.')
    }
    return values[0].toUpperCase()
  }
  // NTAG 424 DNA encrypted PICC data: 16 bytes; truncated CMAC: 8 bytes.
  const picc_data = proofParameter('e', 32)
  const cmac = proofParameter('c', 16)
  let params
  try {
    params = parseContractParams(text.payload)
  } catch {
    throw new Error('The card contract record is invalid.')
  }
  if (![1, 2].includes(params.originVersion)) {
    throw new Error('This card version is not supported by this POS. Update the app and try again.')
  }
  if (!/^(02|03)/i.test(params.backendPk)) throw new Error('The card public key is invalid.')
  const payload = {
    picc_data, cmac,
    backend_pk: params.backendPk.toLowerCase(),
    category: params.category.toLowerCase(),
    version: params.originVersion,
  }
  // Public NDEF metadata only: never retain the URL, PICC data, or CMAC in
  // screen diagnostics. The same parse supplies the displayed and sent version.
  return { payload, metadata: {
    contractRecord: text.payload,
    category: payload.category,
    version: payload.version,
    versionField: params.versionPresent ? text.payload.split(':')[2] : null,
    versionSource: params.versionPresent ? 'explicit' : 'legacy-default',
  } }
}

export function parseProvisioningTag(tag) {
  return readProvisioningTag(tag).payload
}

export function provisioningTagFromNfcEvent(data) {
  let messages
  try {
    messages = data.string()?.messages
  } catch {
    throw new Error('The card data could not be read. Tap the card again.')
  }
  if (!Array.isArray(messages) || messages.length !== 1 || !Array.isArray(messages[0]?.records)) {
    throw new Error('The card must contain one NDEF message with its URL and contract metadata.')
  }
  return { records: messages[0].records.map(record => ({
    type: record?.type === 'U' ? 'uri' : record?.type === 'T' ? 'text' : 'unsupported',
    payload: record?.payload,
  })) }
}

// No retries: a successful proof advances the replay counter, even when later
// checks fail or the HTTP response is lost. A retry must use a fresh tap.
export async function validateProvisioningTag(tag, { authenticate, post, signal, onMetadata }) {
  const { payload, metadata } = readProvisioningTag(tag)
  onMetadata?.(metadata)
  await authenticate()
  const response = await post(CARD_PROVISIONING_PATH, payload, {
    signal, timeout: 45000, requireAuthentication: true,
  })
  const data = response?.data
  const checks = data?.checks
  if (typeof data?.valid !== 'boolean' || !checks ||
      typeof checks.card_proof_valid !== 'boolean') {
    throw new Error('The server returned an incomplete card check. Tap again to retry.')
  }
  // A server's overall flag cannot override a failed or omitted proof/check.
  const passed = data.valid && checks.card_proof_valid &&
    checks.ndef_contract?.status === 'confirmed' &&
    checks.ownership_tokens?.status === 'confirmed' &&
    (checks.linking_token?.status === 'present' || checks.ownership_tokens?.set === true)
  return { ...data, valid: Boolean(passed) }
}

export function provisioningAuthenticationError(error) {
  if (error?.message === 'No private key WIF found for current wallet') {
    return 'This phone is missing its NFC setup key. Use Set up NFC again in Settings.'
  }
  if (error?.response?.status === 404) {
    return 'NFC setup was not found on this card server. Use Set up NFC again in Settings.'
  }
  if (error?.code === 'ECONNABORTED' || error?.code === 'ERR_NETWORK' ||
      (error?.request && !error?.response)) {
    return 'Could not reach the card server to sign in. Check your connection and try again.'
  }
  return 'NFC sign-in failed. Try scanning again. If it still fails, use Set up NFC again in Settings.'
}

export function provisioningErrorMessage(error) {
  if (error?.response) {
    const status = error.response.status
    if (status === 404) return 'Card checking is not available on this server yet.'
    if (status === 401 || status === 403) return 'NFC access could not be authenticated. Re-enable NFC payments in Settings and try again.'
    if (status === 429) return 'Too many card checks. Wait a minute, then tap again.'
    return 'The server could not complete the card check. Tap again to retry.'
  }
  if (error?.code === 'ECONNABORTED' || error?.code === 'ERR_NETWORK' || error?.request) {
    return 'Could not reach the card server. Check your connection, then tap again.'
  }
  return error?.message || 'Could not check the card. Tap again to retry.'
}
