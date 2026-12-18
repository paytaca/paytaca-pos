<template>
  <q-page class="q-pb-xl">
    <MainHeader :title="$t('CheckCard')" back-to="settings" />
    <div class="q-pa-md card-check-content">
      <p>{{ $t('CheckCardDescription') }}</p>
      <q-banner v-if="!walletStore.isLinked || !walletStore.isDeviceValid" rounded class="bg-orange-1 text-dark q-mb-md">
        {{ $t('CheckCardLinkDevice') }}
      </q-banner>
      <q-banner v-else-if="!walletStore.nfcPaymentsEnabled" rounded class="bg-orange-1 text-dark q-mb-md">
        {{ $t('CheckCardEnableNfc') }}
      </q-banner>
      <q-banner v-if="errorMessage" rounded class="bg-red-1 text-negative q-mb-md" role="alert">
        {{ errorMessage }}
      </q-banner>
      <div v-if="scanning || checking" class="text-center q-pa-lg" aria-live="polite">
        <q-spinner v-if="checking" color="primary" size="56px" />
        <q-icon v-else name="nfc" color="primary" size="64px" />
        <div class="text-h6 q-mt-md">{{ $t(checking ? 'CheckingCard' : 'TapCardToCheck') }}</div>
      </div>
      <q-banner v-if="contractMismatch" rounded class="bg-orange-1 text-dark q-mb-md" role="alert">
        {{ $t(cardMetadata?.versionSource === 'legacy-default' ? 'CardCheckLegacyMismatch' : 'CardCheckMetadataMismatch') }}
      </q-banner>
      <q-expansion-item v-if="cardMetadata" icon="info_outline" :label="$t('CardCheckTapDetails')" class="q-mb-md">
        <div class="q-pa-md">
          <p>{{ $t('CardCheckEncodedVersion') }}: {{ cardMetadata.versionField ?? $t('CardCheckVersionAbsent') }}</p>
          <p>{{ $t('CardCheckSubmittedVersion') }}: {{ cardMetadata.version }}</p>
          <div>{{ $t('CardCheckNdefRecord') }}</div>
          <div class="card-contract-record text-caption">{{ cardMetadata.contractRecord }}</div>
        </div>
      </q-expansion-item>
      <q-card v-if="result" flat bordered class="q-mb-lg" aria-live="polite">
        <q-card-section>
          <div class="text-h6" :class="result.valid ? 'text-positive' : 'text-negative'">
            <q-icon :name="result.valid ? 'check_circle' : 'error'" />
            {{ $t(result.valid ? 'CardProvisioningPassed' : 'CardNeedsAttention') }}
          </div>
          <p class="q-mt-sm q-mb-none">{{ $t('CardCheckNotPayment') }}</p>
        </q-card-section>
        <q-separator />
        <q-list separator>
          <q-item v-for="check in checkRows" :key="check.key">
            <q-item-section avatar>
              <q-icon :name="check.passed ? 'check_circle' : 'error_outline'" :color="check.passed ? 'positive' : 'warning'" />
            </q-item-section>
            <q-item-section>
              <q-item-label>{{ $t(check.title) }}</q-item-label>
              <q-item-label v-if="check.label" caption>{{ check.label }}</q-item-label>
              <q-item-label v-else caption>{{ $t(check.passed ? 'CardCheckPassed' : 'CardCheckNotPassed') }}</q-item-label>
            </q-item-section>
          </q-item>
        </q-list>
        <q-card-section v-if="result.recommended_for_distribution === false && result.valid" class="text-warning">
          {{ $t('CardRevisionNotRecommended') }}
        </q-card-section>
      </q-card>
      <q-btn v-if="scanning" outline color="primary" :label="$t('Cancel')" @click="cancelScan" class="full-width" />
      <q-btn v-else color="primary" icon="nfc" :label="$t('ScanCardToCheck')" :loading="starting || checking"
        :disable="!walletStore.nfcPaymentsEnabled || !walletStore.isLinked || !walletStore.isDeviceValid"
        @click="startCheck" class="full-width" />
      <p class="text-caption text-grey q-mt-md">{{ $t('CardCheckFreshTap') }}</p>
    </div>
  </q-page>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { Capacitor } from '@capacitor/core'
import { NFC } from '@exxili/capacitor-nfc'
import MainHeader from 'src/components/MainHeader.vue'
import { useWalletStore } from 'src/stores/wallet'
import { backend } from 'src/card/backend'
import { loadCardMerchantUser } from 'src/card/user'
import { provisioningAuthenticationError, provisioningErrorMessage, provisioningTagFromNfcEvent, validateProvisioningTag } from 'src/card/provisioning.js'

const walletStore = useWalletStore()
const scanning = ref(false)
const starting = ref(false)
const checking = ref(false)
const errorMessage = ref('')
const result = ref(null)
const cardMetadata = ref(null)
const contractMismatch = computed(() => {
  const check = result.value?.checks?.ndef_contract
  return check?.status === 'mismatch' ||
    ['ndef_contract_mismatch', 'ndef_parameters_mismatch'].includes(check?.reason)
})
let offRead = null
let offError = null
let ownsScan = false
let disposed = false
let generation = 0
let controller = null

const checkRows = computed(() => {
  const checks = result.value?.checks || {}
  return [
    { key: 'card_proof_valid', title: 'CardAuthenticity', passed: checks.card_proof_valid === true },
    ...[
      ['ndef_contract', 'CardContractRecord', ['confirmed']],
      ['ownership_tokens', 'CardOwnershipTokens', ['confirmed']],
      ['linking_token', 'CardLinkingToken', ['present']],
      ['contract_revision', 'CardContractRevision', ['confirmed']],
    ].map(([key, title, statuses]) => ({
      key, title,
      passed: statuses.includes(checks[key]?.status) ||
        (key === 'linking_token' && checks.ownership_tokens?.set === true),
      label: checks[key]?.label,
    })),
  ]
})

async function stopScan() {
  const shouldCancel = ownsScan
  ownsScan = false
  scanning.value = false
  offRead?.()
  offError?.()
  offRead = offError = null
  if (shouldCancel && Capacitor.getPlatform() === 'ios') {
    await NFC.cancelScan().catch(() => {})
  }
}

async function cancelScan() {
  generation++
  await stopScan()
}

async function startCheck() {
  if (starting.value || checking.value || scanning.value || disposed) return
  const current = ++generation
  starting.value = true
  result.value = null
  cardMetadata.value = null
  errorMessage.value = ''
  try {
    if (!walletStore.nfcPaymentsEnabled || !walletStore.isLinked || !walletStore.isDeviceValid) {
      throw new Error('Enable NFC payments on a linked POS device first.')
    }
    if (!Capacitor.isNativePlatform() || !(await NFC.isSupported()).supported) {
      throw new Error('Card checking requires the POS app on an NFC-capable phone.')
    }
    // Authenticate before asking for a tap; never retry a consumed proof.
    try {
      await loadCardMerchantUser({ verifyCredentials: true })
    } catch (error) {
      throw new Error(provisioningAuthenticationError(error))
    }
    if (disposed || current !== generation) return
    scanning.value = true
    ownsScan = true
    offRead = NFC.onRead(data => handleRead(data, current))
    offError = NFC.onError(() => {
      if (disposed || current !== generation) return
      errorMessage.value = 'NFC scanning stopped. Please try again.'
      cancelScan()
    })
    if (Capacitor.getPlatform() === 'ios') await NFC.startScan()
  } catch (error) {
    if (!disposed && current === generation) {
      errorMessage.value = provisioningErrorMessage(error)
      await stopScan()
    }
  } finally {
    starting.value = false
  }
}

async function handleRead(data, current) {
  if (!scanning.value || checking.value || disposed || current !== generation) return
  checking.value = true
  controller = new AbortController()
  try {
    // Read only public NDEF data. Do not use the shared scanner's raw-tag logs.
    const tag = provisioningTagFromNfcEvent(data)
    await stopScan()
    if (disposed || current !== generation) return
    const checked = await validateProvisioningTag(tag, {
      authenticate: async () => {}, // The session was prepared before scanning.
      post: (...args) => backend.post(...args),
      signal: controller.signal,
      onMetadata: metadata => { cardMetadata.value = metadata },
    })
    if (!disposed && current === generation) result.value = checked
  } catch (error) {
    if (!disposed && current === generation) errorMessage.value = provisioningErrorMessage(error)
  } finally {
    await stopScan()
    checking.value = false
    controller = null
  }
}

function cleanup() {
  disposed = true
  generation++
  controller?.abort()
  cardMetadata.value = null
  result.value = null
  stopScan()
}
onBeforeRouteLeave(cleanup)
onBeforeUnmount(cleanup)
</script>

<style scoped>
.card-check-content { max-width: 560px; margin: 0 auto; }
.card-contract-record { overflow-wrap: anywhere; font-family: monospace; }
</style>
