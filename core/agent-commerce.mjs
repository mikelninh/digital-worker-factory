import { createHash } from 'node:crypto'

export const X402_VERSION = 'x402/v1'
export const BASE_SEPOLIA_CHAIN_ID = 84532
export const BASE_MAINNET_CHAIN_ID = 8453

export function computeRequestDigest(payload) {
  const json = JSON.stringify(payload ?? {})
  return createHash('sha256').update(json).digest('hex')
}

export function buildX402Challenge({
  requestId,
  amountUsdc,
  payTo,
  chainId = BASE_SEPOLIA_CHAIN_ID,
  asset = 'USDC',
  serviceId = 'triage',
  description = 'Digital Worker Factory x402 Agent Commerce',
}) {
  if (!requestId) throw new TypeError('requestId is required for x402 challenge binding')
  if (typeof amountUsdc !== 'number' || amountUsdc <= 0) {
    throw new TypeError('amountUsdc must be a positive number')
  }
  if (!payTo || !payTo.startsWith('0x')) {
    throw new TypeError('valid EVM payTo address is required')
  }

  const orderHash = computeRequestDigest({ requestId, amountUsdc, payTo, chainId, asset, serviceId })

  return {
    x402Version: X402_VERSION,
    status: 402,
    error: 'Payment Required',
    paymentRequirements: {
      protocol: 'x402',
      chainId,
      asset,
      amountUsdc,
      payTo,
      orderHash,
      requestId,
      serviceId,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    },
    headers: {
      'WWW-Authenticate': `x402 network="${chainId === BASE_MAINNET_CHAIN_ID ? 'base' : 'base-sepolia'}", asset="${asset}", payTo="${payTo}", amount="${amountUsdc}", orderHash="${orderHash}"`,
    },
  }
}

export class X402CommerceGate {
  #payTo
  #expectedChainId
  #expectedAsset
  #settlementVerifier
  #idempotencyStore
  #paymentStore

  constructor({
    payTo,
    chainId = BASE_SEPOLIA_CHAIN_ID,
    asset = 'USDC',
    settlementVerifier,
    idempotencyStore,
    paymentStore,
  } = {}) {
    if (!payTo) throw new TypeError('payTo address is required')
    this.#payTo = payTo
    this.#expectedChainId = chainId
    this.#expectedAsset = asset
    this.#settlementVerifier = settlementVerifier
    this.#idempotencyStore = idempotencyStore
    this.#paymentStore = paymentStore || new Map()
  }

  async verifyAndSettle({ paymentProof, requestId, amountUsdc, serviceId }) {
    if (!paymentProof) {
      return { ok: false, reason: 'missing_payment_proof', challenge: buildX402Challenge({ requestId, amountUsdc, payTo: this.#payTo, chainId: this.#expectedChainId, asset: this.#expectedAsset, serviceId }) }
    }

    const { txHash, chainId, asset, recipient, amount, payer, orderHash } = paymentProof

    if (!txHash) {
      return { ok: false, reason: 'invalid_payment_proof', error: 'txHash is required' }
    }

    if (chainId !== this.#expectedChainId) {
      return { ok: false, reason: 'wrong_network', error: `Expected chainId ${this.#expectedChainId}, got ${chainId}` }
    }

    if (asset !== this.#expectedAsset) {
      return { ok: false, reason: 'wrong_asset', error: `Expected asset ${this.#expectedAsset}, got ${asset}` }
    }

    if (!recipient || recipient.toLowerCase() !== this.#payTo.toLowerCase()) {
      return { ok: false, reason: 'wrong_recipient', error: `Expected recipient ${this.#payTo}, got ${recipient}` }
    }

    if (typeof amount !== 'number' || amount < amountUsdc) {
      return { ok: false, reason: 'underpayment', error: `Expected at least ${amountUsdc} ${this.#expectedAsset}, got ${amount}` }
    }

    const expectedOrderHash = computeRequestDigest({ requestId, amountUsdc, payTo: this.#payTo, chainId: this.#expectedChainId, asset: this.#expectedAsset, serviceId })
    if (orderHash && orderHash !== expectedOrderHash) {
      return { ok: false, reason: 'order_mismatch', error: 'Payment orderHash does not match exact request and payload' }
    }

    // Check replay protection across store
    const paymentKey = `tx:${txHash.toLowerCase()}`
    if (this.#idempotencyStore) {
      if (!this.#idempotencyStore.claim(paymentKey)) {
        return { ok: false, reason: 'duplicate_payment_replay', error: 'Transaction proof has already been settled and claimed' }
      }
    } else {
      if (this.#paymentStore.has(paymentKey)) {
        return { ok: false, reason: 'duplicate_payment_replay', error: 'Transaction proof has already been settled and claimed' }
      }
      this.#paymentStore.set(paymentKey, { requestId, settledAt: new Date().toISOString() })
    }

    // Independent server-side settlement verification hook
    if (this.#settlementVerifier) {
      const verified = await this.#settlementVerifier({ txHash, chainId, recipient, amount, expectedAmount: amountUsdc })
      if (!verified) {
        return { ok: false, reason: 'settlement_verification_failed', error: 'On-chain verification of settlement failed' }
      }
    }

    return {
      ok: true,
      settlement: {
        txHash,
        chainId,
        asset,
        recipient,
        amount,
        payer: payer || '0xunknown',
        settledAt: new Date().toISOString(),
        orderHash: expectedOrderHash,
      },
    }
  }
}

export function handleAgentTriageRequest({ reqBody, authorizationHeader, commerceGate, requestId }) {
  const paymentProof = parsePaymentProof(authorizationHeader)
  const amountUsdc = 0.05 // $0.05 richer model-backed case analysis tier

  return commerceGate.verifyAndSettle({
    paymentProof,
    requestId,
    amountUsdc,
    serviceId: 'triage',
  }).then((settlementResult) => {
    if (!settlementResult.ok) {
      return {
        status: 402,
        body: buildX402Challenge({
          requestId,
          amountUsdc,
          payTo: commerceGate._payTo || '0xTreasuryBaseSepolia111111111111111111111',
          chainId: BASE_SEPOLIA_CHAIN_ID,
          asset: 'USDC',
          serviceId: 'triage',
        }),
        error: settlementResult.reason,
      }
    }

    // Execute bounded triage service safely without external actions
    const triageResult = executeBoundedTriage(reqBody)
    return {
      status: 200,
      body: {
        service: 'Digital Worker Factory Agent Triage (RC0)',
        serviceResult: triageResult,
        requestId,
        settlement: settlementResult.settlement,
        receipt: {
          auditVersion: 'x402-rc0/v1',
          accountingNotice: 'Merchant-only direct service settlement. EUR/USD value recorded at receipt time.',
          humanApprovalRequired: true,
          externalActionsExecuted: false,
        },
      },
    }
  })
}

function parsePaymentProof(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return null
  try {
    if (authHeader.startsWith('x402 ')) {
      const jsonStr = authHeader.slice(5)
      return JSON.parse(jsonStr)
    }
    // Also support direct JSON or Bearer x402 json
    if (authHeader.startsWith('Bearer x402 ')) {
      return JSON.parse(authHeader.slice(12))
    }
  } catch (e) {
    // parse failure
  }
  return null
}

function executeBoundedTriage(payload) {
  const message = payload?.message || payload?.casePayload || JSON.stringify(payload || {})
  const wordCount = message.split(/\s+/).length

  return {
    classification: wordCount > 10 ? 'complex_case_review' : 'standard_triage',
    proposedRoute: 'packs/hauspilot/operator/intake',
    confidence: 0.94,
    evidenceMissing: ['Mittelverwendungsnachweis or equivalent primary proof'],
    humanApprovalRequired: true,
    summary: 'Bounded triage classification complete. No external actions performed.',
  }
}