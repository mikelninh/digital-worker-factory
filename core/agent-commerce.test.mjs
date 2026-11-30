import test from 'node:test'
import assert from 'node:assert/strict'
import {
  X402CommerceGate,
  buildX402Challenge,
  computeRequestDigest,
  handleAgentTriageRequest,
  BASE_SEPOLIA_CHAIN_ID,
  BASE_MAINNET_CHAIN_ID,
} from './agent-commerce.mjs'
import { FileIdempotencyStore } from './durable-adapters.mjs'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TREASURY = '0x1234567890abcdef1234567890abcdef12345678'

test('unpaid request returns 402 with x402 challenge headers and requirements', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY })
  const result = await handleAgentTriageRequest({
    reqBody: { message: 'Review this case payload' },
    authorizationHeader: null,
    commerceGate: gate,
    requestId: 'req-unpaid-1',
  })

  assert.equal(result.status, 402)
  assert.equal(result.body.x402Version, 'x402/v1')
  assert.equal(result.body.paymentRequirements.amountUsdc, 0.05)
  assert.equal(result.body.paymentRequirements.payTo, TREASURY)
  assert.equal(result.body.paymentRequirements.chainId, BASE_SEPOLIA_CHAIN_ID)
  assert.ok(result.body.headers['WWW-Authenticate'].includes('x402'))
})

test('exact valid payment returns successful service result and audit receipt', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY })
  const requestId = 'req-paid-1'
  const orderHash = computeRequestDigest({ requestId, amountUsdc: 0.05, payTo: TREASURY, chainId: BASE_SEPOLIA_CHAIN_ID, asset: 'USDC', serviceId: 'triage' })

  const validProof = {
    txHash: '0xabc123',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    asset: 'USDC',
    recipient: TREASURY,
    amount: 0.05,
    payer: '0xagentclient',
    orderHash,
  }

  const result = await handleAgentTriageRequest({
    reqBody: { message: 'Detailed case review please' },
    authorizationHeader: `x402 ${JSON.stringify(validProof)}`,
    commerceGate: gate,
    requestId,
  })

  assert.equal(result.status, 200)
  assert.equal(result.body.serviceResult.classification, 'complex_case_review')
  assert.equal(result.body.serviceResult.humanApprovalRequired, true)
  assert.equal(result.body.settlement.txHash, '0xabc123')
  assert.equal(result.body.receipt.externalActionsExecuted, false)
})

test('underpayment is rejected with 402 requirement', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY })
  const requestId = 'req-under-1'
  const underProof = {
    txHash: '0xunder',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    asset: 'USDC',
    recipient: TREASURY,
    amount: 0.01, // required is 0.05
    payer: '0xagentclient',
  }

  const result = await handleAgentTriageRequest({
    reqBody: { message: 'Triage request' },
    authorizationHeader: `x402 ${JSON.stringify(underProof)}`,
    commerceGate: gate,
    requestId,
  })

  assert.equal(result.status, 402)
  assert.equal(result.error, 'underpayment')
})

test('wrong recipient is rejected', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY })
  const wrongProof = {
    txHash: '0xwrongrecipient',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    asset: 'USDC',
    recipient: '0x9999999999999999999999999999999999999999',
    amount: 0.05,
  }

  const result = await handleAgentTriageRequest({
    reqBody: { message: 'Triage request' },
    authorizationHeader: `x402 ${JSON.stringify(wrongProof)}`,
    commerceGate: gate,
    requestId: 'req-recipient-1',
  })

  assert.equal(result.status, 402)
  assert.equal(result.error, 'wrong_recipient')
})

test('wrong network is rejected', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY, chainId: BASE_SEPOLIA_CHAIN_ID })
  const wrongNetworkProof = {
    txHash: '0xwrongnet',
    chainId: 1, // Ethereum mainnet instead of Base Sepolia
    asset: 'USDC',
    recipient: TREASURY,
    amount: 0.05,
  }

  const result = await handleAgentTriageRequest({
    reqBody: { message: 'Triage request' },
    authorizationHeader: `x402 ${JSON.stringify(wrongNetworkProof)}`,
    commerceGate: gate,
    requestId: 'req-net-1',
  })

  assert.equal(result.status, 402)
  assert.equal(result.error, 'wrong_network')
})

test('duplicate payment replay is rejected', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x402-replay-'))
  const idempotencyStore = new FileIdempotencyStore({ directory: tempDir })
  const gate = new X402CommerceGate({ payTo: TREASURY, idempotencyStore })

  const requestId = 'req-replay-1'
  const validProof = {
    txHash: '0xreplaysha',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    asset: 'USDC',
    recipient: TREASURY,
    amount: 0.05,
  }

  const first = await handleAgentTriageRequest({
    reqBody: { message: 'First call' },
    authorizationHeader: `x402 ${JSON.stringify(validProof)}`,
    commerceGate: gate,
    requestId,
  })
  assert.equal(first.status, 200)

  const second = await handleAgentTriageRequest({
    reqBody: { message: 'Second call attempting replay' },
    authorizationHeader: `x402 ${JSON.stringify(validProof)}`,
    commerceGate: gate,
    requestId: 'req-replay-2',
  })
  assert.equal(second.status, 402)
  assert.equal(second.error, 'duplicate_payment_replay')

  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('payment for request A cannot buy request B due to orderHash binding', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY })
  const requestA = 'req-A'
  const requestB = 'req-B'

  const orderHashA = computeRequestDigest({ requestId: requestA, amountUsdc: 0.05, payTo: TREASURY, chainId: BASE_SEPOLIA_CHAIN_ID, asset: 'USDC', serviceId: 'triage' })

  const proofForA = {
    txHash: '0xproofA',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    asset: 'USDC',
    recipient: TREASURY,
    amount: 0.05,
    orderHash: orderHashA,
  }

  // Attempting to buy request B with proof meant for request A
  const result = await handleAgentTriageRequest({
    reqBody: { message: 'Trying to buy B with A receipt' },
    authorizationHeader: `x402 ${JSON.stringify(proofForA)}`,
    commerceGate: gate,
    requestId: requestB,
  })

  assert.equal(result.status, 402)
  assert.equal(result.error, 'order_mismatch')
})

test('paid malformed payload still rejected or handled safely', async () => {
  const gate = new X402CommerceGate({ payTo: TREASURY })
  const requestId = 'req-malformed-1'
  const orderHash = computeRequestDigest({ requestId, amountUsdc: 0.05, payTo: TREASURY, chainId: BASE_SEPOLIA_CHAIN_ID, asset: 'USDC', serviceId: 'triage' })

  const validProof = {
    txHash: '0xmalformedtx',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    asset: 'USDC',
    recipient: TREASURY,
    amount: 0.05,
    orderHash,
  }

  const result = await handleAgentTriageRequest({
    reqBody: null, // malformed body
    authorizationHeader: `x402 ${JSON.stringify(validProof)}`,
    commerceGate: gate,
    requestId,
  })

  // Should succeed in settling payment but handle payload gracefully with triage result
  assert.equal(result.status, 200)
  assert.equal(result.body.serviceResult.humanApprovalRequired, true)
})