import "./node-crypto-shims.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createAsyncMutex } from "./async-mutex.mjs";
import * as SDK from "@concordium/web-sdk";
import { buildBasicAccountSigner } from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { getPublicKey } from "@concordium/web-sdk/shims/ed25519";
import { getConcordiumGrpcUrl, parseGrpcUrl } from "@x402/concordium";
import { config, MAX_PAYMENT_MICROCCD, missingPaymentSettings } from "./config.mjs";
import { inspectBadge } from "./registry.mjs";
import { buildSponsoredTransferReview, createDigestBoundSigner, EXACT_PAYMENT_MICROCCD, signableMatchesReview, TESTNET } from "./payment-transaction.mjs";
import { paidFulfillmentHasIndependentProof, readFinalizedPayment } from "./finalized-payment.mjs";
import { allAudit, appendAudit } from "./audit.mjs";
import { createPaymentRecovery, findBlockingPaymentIntent } from "./payment-recovery.mjs";
import { createPaymentStateStore } from "./payment-state-store.mjs";
import { verifyDeliveryReceipt } from "./seller-fulfillment.mjs";

const QUOTE_TTL_MS = 45_000;
const quotes = new Map();
const preparedReviews = new Map();
const acquireBuyerSettlementLock = createAsyncMutex();
const paymentState = createPaymentStateStore(config.paymentStatePath);

const reconcileRecordedPayment = createPaymentRecovery({
  getRecords: allAudit,
  append: appendAudit,
  readFinalized: (expected) => readFinalizedPayment(createGrpcClient(), expected),
  network: TESTNET,
});

export async function reconcilePaymentIntent(intentId, ownerId) {
  const release = await acquireBuyerSettlementLock();
  try {
    const durable = paymentState.getBuyerIntent(intentId, ownerId);
    if (!durable) return await reconcileRecordedPayment(intentId, ownerId);
    if (durable.state === "paid_and_fulfilled") return { status: "already_complete", transactionHash: durable.transactionHash };
    const expected = {
      network: TESTNET, transactionHash: durable.transactionHash, sender: durable.buyer,
      recipient: durable.seller, sponsor: durable.sponsor, amountMicroCcd: durable.amountMicroCcd,
    };
    const grpc = createGrpcClient();
    const chain = await readFinalizedPayment(grpc, expected);
    if (chain.status !== "verified") return { status: chain.status === "mismatch" ? "settlement_mismatch" : "settlement_unresolved", reason: chain.reason, transactionHash: durable.transactionHash };
    paymentState.updateBuyerIntent(intentId, "settlement_verified_fulfillment_pending", { chainReadbackVerified: true, blockHash: chain.blockHash });
    const recovered = await recoverSellerFulfillment(durable, chain);
    if (recovered) {
      const responseDigest = createHash("sha256").update(JSON.stringify(recovered.body)).digest("hex");
      const sellerReceiptDigest = recovered.receipt.receipt?.receiptDigest;
      const existing = allAudit().find((record) => record.parentId === intentId && record.status === "paid_and_finalized");
      const receipt = existing || appendAudit({
        status: "paid_and_finalized", parentId: intentId, network: TESTNET,
        transactionHash: durable.transactionHash, buyer: durable.buyer, seller: durable.seller,
        sponsor: durable.sponsor, amountMicroCcd: durable.amountMicroCcd, asset: "CCD",
        buyerBadge: config.buyerBadge, sellerBadge: config.sellerBadge, requestDigest: durable.requestDigest,
        responseDigest, chainReadbackVerified: true, sellerReceiptDigest,
        explorerUrl: `https://testnet.ccdscan.io/?d=transaction&dsh=${durable.transactionHash}`,
        finality: "Buyer-side Testnet gRPC verification plus a seller receipt signature verified against the current CIS-8004 agentWallet account credentials.",
      }, { durable: true });
      paymentState.updateBuyerIntent(intentId, "paid_and_fulfilled", {
        chainReadbackVerified: true, blockHash: chain.blockHash,
        fulfillmentReceiptId: receipt.id, responseDigest, sellerReceiptDigest,
      });
      return { status: "paid_and_finalized", transactionHash: durable.transactionHash, resource: recovered.body, deliveryReceipt: recovered.receipt, receipt };
    }
    return { status: "settlement_verified_fulfillment_unconfirmed", transactionHash: durable.transactionHash };
  }
  finally { release(); }
}

async function recoverSellerFulfillment(intent, chainVerification) {
  if (!config.sellerRecoveryToken || !/^[0-9a-f]{64}$/iu.test(intent.requestDigest || "")) return null;
  try {
    const grpc = createGrpcClient();
    const sellerIdentityVerification = await inspectBadge(config.sellerBadge, config.sellerPayTo, { expectedResourceUrl: config.sellerResourceUrl });
    if (sellerIdentityVerification.status !== "verified") return null;
    const endpoint = new URL(config.sellerResourceUrl);
    endpoint.pathname = "/fulfillment/recover";
    endpoint.search = "";
    endpoint.hash = "";
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${config.sellerRecoveryToken}` },
      body: JSON.stringify({ requestDigest: intent.requestDigest }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200 || !String(response.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
      await response.body?.cancel();
      return null;
    }
    const body = await readBoundedJsonBody(response);
    const settlement = paymentResponseBody(response);
    const transaction = paymentTransaction(response);
    const receipt = deliveryReceipt(response);
    const expectedPayment = {
      network: TESTNET, transactionHash: intent.transactionHash, sender: intent.buyer,
      recipient: intent.seller, sponsor: intent.sponsor, amountMicroCcd: intent.amountMicroCcd,
      asset: "CCD", requestDigest: intent.requestDigest, buyerBadge: config.buyerBadge,
      sellerBadge: config.sellerBadge, sellerWallet: config.sellerPayTo, blockHash: chainVerification.blockHash,
    };
    if (!await paidFulfillmentHasIndependentProof({
      httpStatus: response.status, contentType: response.headers.get("content-type"), settlement,
      responseTransaction: transaction, body, sellerReceipt: receipt, expectedPayment,
      expectedTransactionHash: intent.transactionHash, chainVerification,
      getSellerAccountInfo: (sellerWallet) => grpc.getAccountInfo(SDK.AccountAddress.fromBase58(sellerWallet)),
      sellerIdentityVerification,
    })) return null;
    return { body, receipt };
  } catch { return null; }
}

export function listBuyerPaymentIntents(ownerId) {
  return paymentState.listBuyerIntents(ownerId).map((record) => {
    const status = record.state === "dispatch_unknown" || record.state === "settlement_unknown"
      ? "settlement_unresolved"
      : record.state === "settlement_verified_fulfillment_pending" ? "payment_finalized_fulfillment_pending"
        : record.state === "paid_and_fulfilled" ? "paid_and_finalized" : "payment_rejected";
    return {
      id: record.id, parentId: record.id, timestamp: record.updatedAt || record.createdAt, status,
      network: record.network, transactionHash: record.transactionHash, buyer: record.buyer,
      seller: record.seller, sponsor: record.sponsor, amountMicroCcd: record.amountMicroCcd,
      asset: record.asset, chainReadbackVerified: record.chainReadbackVerified === true,
      responseDigest: record.responseDigest, sellerReceiptDigest: record.sellerReceiptDigest,
    };
  });
}

function createGrpcClient() {
  const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(TESTNET));
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl());
}

function microCcd(value) {
  return BigInt(SDK.CcdAmount.toMicroCcd(value));
}

async function readTransactionSnapshot(expiry) {
  if (config.network !== TESTNET) throw new Error("Only Concordium Testnet is supported.");
  const grpc = createGrpcClient();
  const buyerAddress = SDK.AccountAddress.fromBase58(config.accountAddress);
  const sponsorAddress = SDK.AccountAddress.fromBase58(config.sponsorAddress);
  const [nextNonce, buyer, sponsor, chainParameters] = await Promise.all([
    grpc.getNextAccountNonce(buyerAddress),
    grpc.getAccountInfo(buyerAddress),
    grpc.getAccountInfo(sponsorAddress),
    grpc.getBlockChainParameters(),
  ]);
  if (!nextNonce.allFinal) throw new Error("The buyer account nonce is not final. Wait and prepare a fresh review.");
  const credential = buyer.accountCredentials?.[0]?.value?.contents?.credentialPublicKeys;
  if (buyer.accountThreshold !== 1 || credential?.threshold !== 1 || !credential.keys?.[0]) {
    const keyCount = Object.keys(credential?.keys || {}).length;
    throw new Error(`The configured buyer signer cannot satisfy this account policy (account threshold ${buyer.accountThreshold}; first credential threshold ${credential?.threshold ?? "unavailable"}; ${keyCount} credential key(s)). Configure a signer matching the on-chain threshold.`);
  }
  if (!/^[0-9a-f]{64}$/iu.test(config.privateKey)) throw new Error("The configured buyer signer is unavailable for a secure key match check.");
  const derivedKey = Buffer.from(await getPublicKey(Buffer.from(config.privateKey, "hex"))).toString("hex");
  if (derivedKey.toLowerCase() !== credential.keys[0].verifyKey.toLowerCase()) {
    throw new Error("The configured buyer key does not match the first on-chain credential key.");
  }
  const buyerBalance = microCcd(buyer.accountAvailableBalance);
  const sponsorBalance = microCcd(sponsor.accountAvailableBalance);
  const prepared = buildSponsoredTransferReview({
    network: config.network,
    sender: config.accountAddress,
    recipient: config.sellerPayTo,
    sponsor: config.sponsorAddress,
    amountMicroCcd: "1000000",
    asset: "CCD",
    nonce: nextNonce.nonce,
    expiry,
    chainParameters,
  });
  const fee = BigInt(prepared.review.feeMicroCcd);
  if (buyerBalance < 1_000_000n) throw new Error("Buyer available balance is below the 1 CCD payment amount.");
  if (sponsorBalance < fee) throw new Error("Sponsor available balance is below the estimated network fee.");
  return {
    ...prepared,
    snapshot: {
      buyerBalanceMicroCcd: buyerBalance.toString(),
      sponsorBalanceMicroCcd: sponsorBalance.toString(),
      buyerThreshold: buyer.accountThreshold,
      credentialThreshold: credential.threshold,
      signerKeyMatches: true,
      nonceFinal: nextNonce.allFinal,
      chainParameters,
    },
  };
}

async function verifiedQuoteSnapshot(quote, allowUsed = false) {
  if (!quote || (!allowUsed && quote.used) || quote.expiresAt <= Date.now()) throw new Error("This quote expired or was already used. Request a fresh quote.");
  const [sellerVerification, buyerVerification] = await Promise.all([
    inspectBadge(config.sellerBadge, config.sellerPayTo, { expectedResourceUrl: config.sellerResourceUrl }),
    inspectBadge(config.buyerBadge, config.accountAddress),
  ]);
  if (sellerVerification.status !== "verified" || buyerVerification.status !== "verified") throw new Error("Buyer or seller Registry verification changed. Prepare a new quote.");
  const challenge = await requestChallenge();
  if (challenge.error || !challengeMatchesQuote(challenge, quote)) throw new Error("The seller challenge changed. Prepare a new quote and transaction review.");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",")}}`;
  return JSON.stringify(value);
}

export function challengeMatchesQuote(challenge, quote) {
  return JSON.stringify(challenge?.summary) === JSON.stringify(quote?.summary)
    && canonicalJson(challenge?.requirement) === canonicalJson(quote?.requirement)
    && canonicalJson(challenge?.payload?.resource) === canonicalJson(quote?.challenge?.resource)
    && canonicalJson(challenge?.payload?.extensions || {}) === canonicalJson(quote?.challenge?.extensions || {});
}

function reviewResponse(reviewId, prepared) {
  const expiryEpochSeconds = prepared.review.expiryEpochSeconds;
  return {
    status: "review_ready",
    reviewId,
    reviewExpiresAt: new Date(Math.min(expiryEpochSeconds * 1000, Date.now() + QUOTE_TTL_MS)).toISOString(),
    review: {
      ...prepared.review,
      transactionExpiry: new Date(expiryEpochSeconds * 1000).toISOString(),
      buyerAvailableBalanceMicroCcd: prepared.snapshot.buyerBalanceMicroCcd,
      sponsorAvailableBalanceMicroCcd: prepared.snapshot.sponsorBalanceMicroCcd,
      requiredSignatures: {
        accountThreshold: prepared.snapshot.buyerThreshold,
        credentialThreshold: prepared.snapshot.credentialThreshold,
        signerKeyMatchesOnChain: prepared.snapshot.signerKeyMatches,
      },
    },
    paymentEnabled: config.paymentsEnabled,
  };
}

function parsePaymentRequired(response) {
  const encoded = response.headers.get("payment-required");
  if (!encoded || encoded.length > 8192 || !/^[A-Za-z0-9+/_-]+={0,2}$/u.test(encoded) || encoded.length % 4 === 1) return null;
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    return JSON.parse(decoded);
  } catch { return null; }
}

function candidatesFrom(payload) {
  return Array.isArray(payload?.accepts) && payload.accepts.length <= 8 ? payload.accepts : [];
}

function isLoopbackHostname(hostname) {
  return new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(hostname.toLowerCase());
}

export function inspectRequirement(requirement, policy = config) {
  const allowedFields = new Set(["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds", "extra"]);
  if (!requirement || typeof requirement !== "object" || Array.isArray(requirement)
    || Object.keys(requirement).some((key) => !allowedFields.has(key))) {
    return { ok: false, reason: "The x402 payment requirement has unsupported fields." };
  }
  const amount = requirement.amount;
  const payTo = requirement?.payTo;
  const asset = requirement?.asset;
  const network = requirement?.network;
  const scheme = requirement?.scheme;
  if (scheme !== "exact") return { ok: false, reason: "Only the exact x402 payment scheme is allowed." };
  if (network !== policy.network) return { ok: false, reason: "The x402 quote is not for Concordium testnet." };
  if (asset !== policy.asset) return { ok: false, reason: "The x402 quote is not for the configured native CCD asset." };
  if (typeof amount !== "string" || !/^\d+$/u.test(amount)) return { ok: false, reason: "The x402 amount is missing or malformed." };
  const configuredCap = policy.maxSpendMicroCcd ? BigInt(policy.maxSpendMicroCcd) : 0n;
  if (configuredCap <= 0n || configuredCap > MAX_PAYMENT_MICROCCD) return { ok: false, reason: "The configured buyer spend ceiling must be between 1 microCCD and 1 CCD." };
  if (BigInt(amount) <= 0n || BigInt(amount) > configuredCap || BigInt(amount) > MAX_PAYMENT_MICROCCD) return { ok: false, reason: "The requested amount exceeds the configured or hard 1 CCD spend ceiling." };
  if (BigInt(amount) !== EXACT_PAYMENT_MICROCCD) return { ok: false, reason: "This prototype currently supports an exact 1 CCD payment only." };
  if (payTo !== policy.sellerPayTo) return { ok: false, reason: "The x402 recipient does not match the configured seller payment wallet." };
  const expirySeconds = requirement?.maxTimeoutSeconds;
  if (!Number.isInteger(expirySeconds) || expirySeconds <= 5 || expirySeconds > 300) return { ok: false, reason: "The quote expiry must be an integer from 6 through 300 seconds." };
  const feePayer = requirement?.extra?.feePayer ?? requirement?.feePayer;
  if (!requirement.extra || typeof requirement.extra !== "object" || Array.isArray(requirement.extra)
    || Object.keys(requirement.extra).some((key) => key !== "feePayer")) {
    return { ok: false, reason: "The x402 fee payer metadata is missing or contains unsupported fields." };
  }
  if (typeof feePayer !== "string" || feePayer.length < 8) return { ok: false, reason: "The quote does not identify the sponsored fee payer." };
  if (!policy.sponsorAddress) return { ok: false, reason: "The configured sponsor fee payer is missing." };
  if (feePayer !== policy.sponsorAddress) return { ok: false, reason: "The quote fee payer does not match the configured sponsor." };
  return {
    ok: true,
    summary: { scheme, network, asset, amountMicroCcd: amount, payTo, maxTimeoutSeconds: expirySeconds, feePayer },
  };
}

export function parseChallenge(response, policy = config) {
  if (response.status !== 402) return { error: `Expected HTTP 402, received ${response.status}.` };
  const payload = parsePaymentRequired(response);
  if (!payload) return { error: "The 402 response did not contain a readable x402 payment challenge." };
  if (payload.x402Version !== 2) return { error: "Only x402 v2 payment challenges are supported." };
  if (!payload.resource || typeof payload.resource !== "object" || Array.isArray(payload.resource)) {
    return { error: "The x402 v2 challenge is missing its resource object." };
  }
  if (Object.keys(payload).some((key) => !new Set(["x402Version", "error", "resource", "accepts", "extensions"]).has(key))) {
    return { error: "The x402 v2 challenge has an unsupported or malformed shape." };
  }
  if (Object.keys(payload.resource).some((key) => !new Set(["url", "description", "mimeType"]).has(key))) {
    return { error: "The x402 challenge resource contains unsupported fields." };
  }
  const expectedResource = policy.sellerResourceUrl;
  let declaredResource;
  try {
    const resourceUrl = payload.resource?.url;
    const parsed = new URL(resourceUrl);
    const expected = new URL(expectedResource);
    const expectedLocalHttp = expected.protocol === "http:" && isLoopbackHostname(expected.hostname);
    const supportedExpectedOrigin = expected.protocol === "https:" || expectedLocalHttp;
    if (typeof resourceUrl !== "string" || parsed.href !== expected.href || resourceUrl !== expected.href || !supportedExpectedOrigin
      || parsed.username || parsed.password || parsed.hash || expected.username || expected.password || expected.hash) {
      return { error: "The x402 challenge resource does not match the configured secure seller resource." };
    }
    if (response.url && new URL(response.url).href !== expected.href) {
      return { error: "The x402 response origin or resource URL changed from the configured seller endpoint." };
    }
    declaredResource = Object.freeze({ ...payload.resource, url: parsed.href });
  } catch {
    return { error: "The x402 challenge is missing a valid configured resource URL." };
  }
  if (payload.extensions && (typeof payload.extensions !== "object" || Array.isArray(payload.extensions) || Object.keys(payload.extensions).length > 0)) {
    return { error: "This buyer does not support x402 challenge extensions." };
  }
  const requirements = candidatesFrom(payload);
  for (const requirement of requirements) {
    const check = inspectRequirement(requirement, policy);
    if (check.ok) return { payload: { ...payload, resource: declaredResource }, requirement, summary: { ...check.summary, resourceUrl: declaredResource.url } };
  }
  const firstFailure = requirements.map((requirement) => inspectRequirement(requirement, policy)).find((result) => !result.ok);
  return { error: firstFailure?.reason || "The x402 challenge did not offer a supported payment requirement." };
}

async function requestChallenge() {
  const response = await fetch(config.sellerResourceUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  const challenge = parseChallenge(response);
  await response.body?.cancel();
  return challenge;
}

export async function createQuote(ownerId, dependencies = {}) {
  const policyConfig = dependencies.config || config;
  const verifyIdentity = dependencies.inspectBadge || inspectBadge;
  const fetchChallenge = dependencies.requestChallenge || requestChallenge;
  const missing = [];
  if (!policyConfig.sellerBadge) missing.push("SELLER_BADGE");
  if (!policyConfig.buyerBadge) missing.push("BUYER_BADGE");
  if (!policyConfig.accountAddress) missing.push("CCD_ACCOUNT_ADDRESS");
  if (!policyConfig.sellerPayTo) missing.push("SELLER_PAY_TO");
  if (!policyConfig.sellerResourceUrl) missing.push("SELLER_RESOURCE_URL");
  if (!policyConfig.maxSpendMicroCcd) missing.push("MAX_SPEND_MICROCCD");
  if (missing.length) {
    return { status: "blocked", message: "The buyer or seller policy is not configured for a quote.", missing };
  }

  const [sellerVerification, buyerVerification] = await Promise.all([
    verifyIdentity(policyConfig.sellerBadge, policyConfig.sellerPayTo, { expectedResourceUrl: policyConfig.sellerResourceUrl }),
    verifyIdentity(policyConfig.buyerBadge, policyConfig.accountAddress),
  ]);
  const verification = { seller: sellerVerification, buyer: buyerVerification };
  if (sellerVerification.status !== "verified" || buyerVerification.status !== "verified") {
    return { status: "blocked", message: "Buyer or seller identity verification failed. No payment quote was accepted.", verification };
  }

  try {
    const challenge = await fetchChallenge();
    if (challenge.error) return { status: "blocked", message: challenge.error };
    const id = randomUUID();
    const expiresAt = Date.now() + QUOTE_TTL_MS;
    quotes.set(id, { id, ownerId, expiresAt, requirement: challenge.requirement, summary: challenge.summary, verification, challenge: challenge.payload, used: false });
    for (const [key, quote] of quotes) if (quote.expiresAt <= Date.now() || quote.used) quotes.delete(key);
    return { status: "quoted", quoteId: id, checkedAt: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(), verification, payment: challenge.summary, spendCapMicroCcd: policyConfig.maxSpendMicroCcd, paymentEnabled: policyConfig.paymentsEnabled };
  } catch (error) {
    return { status: "unavailable", message: error.name === "TimeoutError" ? "The seller quote timed out. No payment was made." : "The seller quote could not be read. No payment was made." };
  }
}

export async function prepareTransactionReview(quoteId, ownerId) {
  const quote = quotes.get(quoteId);
  if (!quote || quote.ownerId !== ownerId || quote.reviewReserved) return { status: "blocked", message: "This quote belongs to another buyer session, has expired, or already has a transaction review. Request a fresh quote." };
  quote.reviewReserved = true;
  try {
    for (const [id, item] of preparedReviews) if (item.expiresAt <= Date.now()) preparedReviews.delete(id);
    await verifiedQuoteSnapshot(quote);
    const timeout = Math.min(quote.summary.maxTimeoutSeconds - 5, 45);
    const expiryEpochSeconds = Math.floor(Date.now() / 1000) + timeout;
    const prepared = await readTransactionSnapshot(SDK.TransactionExpiry.fromEpochSeconds(expiryEpochSeconds));
    const reviewId = randomUUID();
    const expiresAt = Math.min(quote.expiresAt, expiryEpochSeconds * 1000);
    preparedReviews.set(reviewId, { quoteId, ownerId, prepared, expiresAt, approved: false });
    return { ...reviewResponse(reviewId, prepared), reviewExpiresAt: new Date(expiresAt).toISOString() };
  } catch (error) {
    quote.reviewReserved = false;
    return { status: "blocked", message: error.message || "A fresh transaction review could not be prepared." };
  }
}

export async function approveTransactionReview(reviewId, signingDigest, ownerId) {
  const record = preparedReviews.get(reviewId);
  if (record && record.ownerId !== ownerId) return { status: "blocked", message: "This transaction review belongs to another buyer session." };
  if (!record || record.approved || record.expiresAt <= Date.now()) {
    preparedReviews.delete(reviewId);
    return { status: "blocked", message: "This transaction review expired or was already approved. Prepare and review it again." };
  }
  if (record.approving) return { status: "blocked", message: "This transaction review is already being checked. Wait for the current approval result." };
  if (signingDigest !== record.prepared.review.signingDigest) {
    preparedReviews.delete(reviewId);
    return { status: "review_changed", message: "The approved digest does not match the prepared transaction. Review a fresh transaction." };
  }
  record.approving = true;
  try {
    const quote = quotes.get(record.quoteId);
    await verifiedQuoteSnapshot(quote);
    const fresh = await readTransactionSnapshot(record.prepared.signable.header.expiry);
    const originalReview = reviewResponse(reviewId, record.prepared).review;
    const freshReview = reviewResponse(reviewId, fresh).review;
    if (JSON.stringify(originalReview) !== JSON.stringify(freshReview)) {
      preparedReviews.delete(reviewId);
      return { status: "review_changed", message: "Nonce, fee, balance, identity, challenge, or transaction details changed. Prepare and approve a new review." };
    }
  } catch (error) {
    preparedReviews.delete(reviewId);
    return { status: "review_changed", message: error.message || "Fresh pre-approval checks failed. Prepare a new review." };
  } finally {
    record.approving = false;
  }
  record.approved = true;
  quotes.get(record.quoteId).used = true;
  return {
    status: "approved_unsubmitted",
    approvalId: reviewId,
    signingDigest,
    message: "Approval was recorded for this exact transaction. Continue only if the displayed 1 CCD Testnet payment is intended.",
  };
}

export function paymentTransaction(response) {
  const encoded = response.headers.get("payment-response") || response.headers.get("x-payment-response");
  if (!encoded) return null;
  for (const value of [encoded, Buffer.from(encoded, "base64url").toString("utf8")]) {
    try {
      const payload = JSON.parse(value);
      if (payload?.success !== true || payload.network !== config.network || typeof payload.transaction !== "string") continue;
      if (!/^(?:0x)?[0-9a-f]{64}$/iu.test(payload.transaction)) continue;
      return payload.transaction.replace(/^0x/iu, "").toLowerCase();
    } catch { /* Try the other encoding. */ }
  }
  return null;
}

function jsonSafe(value) {
  if (typeof value === "bigint") return value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER) ? value.toString() : Number(value);
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  return value;
}

function paymentResponseBody(response) {
  const encoded = response.headers.get("payment-response") || response.headers.get("x-payment-response");
  if (!encoded) return null;
  for (const value of [encoded, Buffer.from(encoded, "base64").toString("utf8"), Buffer.from(encoded, "base64url").toString("utf8")]) {
    try { return JSON.parse(value); } catch { /* Try the other wire encoding. */ }
  }
  return null;
}

function deliveryReceipt(response) {
  const encoded = response.headers.get("x-countercheck-delivery-receipt");
  if (!encoded || encoded.length > 8192) return null;
  try { return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); }
  catch { return null; }
}

export function settlementOutcomeIsUnresolved(statusCode, settlement, fulfillmentConfirmed = false) {
  return statusCode < 200 || statusCode >= 300 || settlement?.success !== true || fulfillmentConfirmed !== true;
}

export async function readBoundedJsonBody(response, maxBytes = 1_048_576) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && /^\d+$/u.test(declaredLength) && Number(declaredLength) > maxBytes) {
    throw new Error("The seller resource response exceeded the buyer size limit.");
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("The seller resource response exceeded the buyer size limit.");
    }
    chunks.push(value);
  }
  try {
    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { return null; }
}

export async function confirmPurchase(approvalId, signingDigest, ownerId) {
  const missing = missingPaymentSettings();
  if (missing.length) return { status: "blocked", message: "The local payment policy is not enabled or fully configured.", missing };
  const record = preparedReviews.get(approvalId);
  if (record && record.ownerId !== ownerId) return { status: "blocked", message: "This transaction approval belongs to another buyer session." };
  if (!record || !record.approved || record.processing || record.expiresAt <= Date.now()
    || signingDigest !== record.prepared.review.signingDigest) {
    return { status: "blocked", message: "This exact transaction approval is missing, expired, or already used. Prepare and approve a fresh review." };
  }
  record.processing = true;
  const releaseBuyerSettlementLock = await acquireBuyerSettlementLock();
  const quote = quotes.get(record.quoteId);
  let settlementRequestStarted = false;
  let expectedTransactionHash = null;
  let dispatchIntent = null;
  try {
    if (record.expiresAt <= Date.now()) throw new Error("This transaction approval expired while waiting for the buyer account lock. Prepare and approve a fresh review.");
    if (!signableMatchesReview(record.prepared.signable, record.prepared.review)) throw new Error("The prepared transaction no longer matches its reviewed digest.");
    await verifiedQuoteSnapshot(quote, true);
    const fresh = await readTransactionSnapshot(record.prepared.signable.header.expiry);
    if (JSON.stringify(reviewResponse(approvalId, fresh).review) !== JSON.stringify(reviewResponse(approvalId, record.prepared).review)) {
      throw new Error("Nonce, fee, balance, identity, challenge, or transaction details changed. Prepare a new review.");
    }

    const previousIntent = paymentState.findBlockingBuyerIntent()
      || findBlockingPaymentIntent(allAudit(), ownerId ? createHash("sha256").update(ownerId).digest("hex") : undefined);
    if (previousIntent) throw new Error("A prior payment intent is still unresolved or its fulfilment is unconfirmed. Reconcile it before authorizing another payment.");

    const signer = createDigestBoundSigner(signingDigest, buildBasicAccountSigner(config.privateKey));
    const signed = await SDK.Transaction.sign(record.prepared.signable, signer);
    expectedTransactionHash = Buffer.from(SDK.Transaction.getAccountTransactionHash(SDK.Transaction.finalize(signed))).toString("hex");
    const signedTransaction = jsonSafe(SDK.Transaction.toJSON(signed));
    const paymentPayload = {
      x402Version: 2,
      payload: { signedTransaction },
      resource: quote.challenge.resource,
      accepted: quote.requirement,
    };
    const encoded = Buffer.from(JSON.stringify(paymentPayload)).toString("base64");
    const intentId = randomUUID();
    const claim = paymentState.claimBuyerIntent({
      id: intentId, ownerId, transactionHash: expectedTransactionHash, signingDigest,
      network: TESTNET, buyer: record.prepared.review.sender, seller: record.prepared.review.recipient,
      sponsor: record.prepared.review.sponsor, amountMicroCcd: record.prepared.review.amountMicroCcd,
      asset: "CCD", feeMicroCcd: record.prepared.review.feeMicroCcd, quoteId: record.quoteId, approvalId,
      requestDigest: createHash("sha256").update(canonicalJson(paymentPayload)).digest("hex"),
    });
    if (!claim.claimed) throw new Error("A durable payment intent already exists for this buyer account. Reconcile it before another payment.");
    settlementRequestStarted = true;
    dispatchIntent = appendAudit({
      id: intentId,
      status: "settlement-dispatch-intent",
      quoteId: record.quoteId,
      signingDigest,
      ...(ownerId ? { buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex") } : {}),
      network: TESTNET,
      transactionHash: expectedTransactionHash,
      buyer: record.prepared.review.sender,
      seller: record.prepared.review.recipient,
      sponsor: record.prepared.review.sponsor,
      amountMicroCcd: record.prepared.review.amountMicroCcd,
      asset: "CCD",
      requestDigest: createHash("sha256").update(canonicalJson(paymentPayload)).digest("hex"),
      feeMicroCcd: record.prepared.review.feeMicroCcd,
      note: "Signed transaction hash and reviewed fields are durably recorded before the seller request. No private key or signed transaction payload is stored. If the process stops here, check Testnet before any retry.",
    }, { durable: true });
    const response = await fetch(config.sellerResourceUrl, {
      method: "GET",
      headers: { accept: "application/json", "payment-signature": encoded },
      redirect: "error",
      signal: AbortSignal.timeout(100_000),
    });
    const body = await readBoundedJsonBody(response);
    const settlement = paymentResponseBody(response);
    const transaction = paymentTransaction(response);
    const sellerReceipt = deliveryReceipt(response);
    const expectedPayment = {
      network: TESTNET,
      transactionHash: expectedTransactionHash,
      sender: record.prepared.review.sender,
      recipient: record.prepared.review.recipient,
      sponsor: record.prepared.review.sponsor,
      amountMicroCcd: record.prepared.review.amountMicroCcd,
      asset: "CCD",
      requestDigest: createHash("sha256").update(canonicalJson(paymentPayload)).digest("hex"),
      sellerBadge: config.sellerBadge,
      sellerWallet: config.sellerPayTo,
      buyerBadge: config.buyerBadge,
    };
    const grpc = createGrpcClient();
    const chainVerification = await readFinalizedPayment(grpc, expectedPayment);
    const sellerIdentityVerification = await inspectBadge(config.sellerBadge, config.sellerPayTo, { expectedResourceUrl: config.sellerResourceUrl });
    const fulfillmentConfirmed = await paidFulfillmentHasIndependentProof({
      httpStatus: response.status,
      contentType: response.headers.get("content-type"),
      settlement,
      responseTransaction: transaction,
      body,
      sellerReceipt,
      expectedTransactionHash,
      chainVerification,
      expectedPayment: { ...expectedPayment, blockHash: chainVerification.blockHash },
      getSellerAccountInfo: (sellerWallet) => grpc.getAccountInfo(SDK.AccountAddress.fromBase58(sellerWallet)),
      sellerIdentityVerification,
    });
    if (chainVerification.status === "verified" && !fulfillmentConfirmed) {
      paymentState.updateBuyerIntent(intentId, "settlement_verified_fulfillment_pending", { chainReadbackVerified: true, blockHash: chainVerification.blockHash });
      try {
        appendAudit({ status: "payment_finalized_fulfillment_pending", parentId: dispatchIntent.id, quoteId: record.quoteId, signingDigest,
          ...(ownerId ? { buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex") } : {}),
          transactionHash: expectedTransactionHash, network: TESTNET, buyer: record.prepared.review.sender,
          seller: record.prepared.review.recipient, sponsor: record.prepared.review.sponsor,
          amountMicroCcd: record.prepared.review.amountMicroCcd, asset: "CCD", chainReadbackVerified: true,
          note: "The transfer is finalized, but a matching seller settlement response and paid resource were not received. No content-release or paid-receipt claim is made; recover fulfilment only through a separately verified idempotent seller flow." });
      } catch { /* Keep finality and fulfilment as separate facts if audit storage fails. */ }
      return {
        status: "settlement_verified_fulfillment_unconfirmed",
        message: "The exact payment is finalized on Testnet, but paid fulfilment could not be confirmed. Do not pay again; reconcile fulfilment with the seller.",
        transaction: expectedTransactionHash,
      };
    }
    if (settlementOutcomeIsUnresolved(response.status, settlement, fulfillmentConfirmed)) {
      paymentState.updateBuyerIntent(intentId, "settlement_unknown", { chainReadbackVerified: chainVerification.status === "verified" });
      try {
        appendAudit({ status: "settlement_unresolved", parentId: dispatchIntent.id, quoteId: record.quoteId, signingDigest, network: TESTNET,
          ...(ownerId ? { buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex") } : {}),
          transactionHash: expectedTransactionHash,
          amountMicroCcd: record.prepared.review.amountMicroCcd, seller: record.prepared.review.recipient,
          note: `The payment response and buyer-side finalized transfer did not establish paid fulfilment (${chainVerification.reason || "seller_response_incomplete_or_mismatched"}). Do not retry; reconcile the recorded transaction hash against Testnet first.` });
      } catch { /* Never turn an uncertain settlement into success if audit storage is unavailable. */ }
      return {
        status: "settlement_unresolved",
        message: "The payment request was sent, but the buyer could not independently verify the exact finalized transfer and paid fulfillment. No success receipt was recorded. Do not retry; reconcile the expected transaction hash on Testnet first.",
        settlement: settlement?.errorReason || chainVerification.reason || "paid_resource_response_missing",
        transaction: expectedTransactionHash,
      };
    }
    const receipt = appendAudit({
      status: "paid_and_finalized",
      parentId: dispatchIntent.id,
      quoteId: record.quoteId,
      ...(ownerId ? { buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex") } : {}),
      network: TESTNET,
      transactionHash: expectedTransactionHash,
      buyer: record.prepared.review.sender,
      seller: record.prepared.review.recipient,
      sponsor: record.prepared.review.sponsor,
      amountMicroCcd: record.prepared.review.amountMicroCcd,
      asset: "CCD",
      buyerBadge: config.buyerBadge,
      sellerBadge: config.sellerBadge,
      requestDigest: expectedPayment.requestDigest,
      responseDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
      sellerReceiptDigest: sellerReceipt.receipt.receiptDigest,
      feeMicroCcd: record.prepared.review.feeMicroCcd,
      independentCheck: true,
      chainReadbackVerified: true,
      finality: "buyer-side Testnet gRPC lookup by locally computed transaction hash matched a finalized transfer, buyer, seller, sponsor, and amount; no separate explorer API read was made",
      explorerUrl: `https://testnet.ccdscan.io/?d=transaction&dsh=${expectedTransactionHash}`,
    });
    paymentState.updateBuyerIntent(intentId, "paid_and_fulfilled", {
      chainReadbackVerified: true, blockHash: chainVerification.blockHash, fulfillmentReceiptId: receipt.id,
      responseDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
      sellerReceiptDigest: sellerReceipt.receipt.receiptDigest,
    });
    return {
      status: "paid_and_finalized",
      message: "Payment finalized on Concordium Testnet. The seller returned the paid resource.",
      transactionHash: expectedTransactionHash,
      receipt,
      deliveryReceipt: sellerReceipt,
      resource: body,
      explorerUrl: `https://testnet.ccdscan.io/?d=transaction&dsh=${expectedTransactionHash}`,
    };
  } catch (error) {
    if (settlementRequestStarted) {
      const expectedPayment = expectedTransactionHash ? {
        network: TESTNET,
        transactionHash: expectedTransactionHash,
        sender: record.prepared.review.sender,
        recipient: record.prepared.review.recipient,
        sponsor: record.prepared.review.sponsor,
        amountMicroCcd: record.prepared.review.amountMicroCcd,
      } : null;
      const chainVerification = expectedPayment
        ? await readFinalizedPayment(createGrpcClient(), expectedPayment)
        : { status: "unresolved", reason: "expected_transaction_hash_unavailable" };
      if (chainVerification.status === "verified") {
        if (dispatchIntent) paymentState.updateBuyerIntent(dispatchIntent.id, "settlement_verified_fulfillment_pending", { chainReadbackVerified: true, blockHash: chainVerification.blockHash });
        try {
          appendAudit({ status: "payment_finalized_fulfillment_pending", ...(dispatchIntent ? { parentId: dispatchIntent.id } : {}), quoteId: record.quoteId, signingDigest,
            ...(ownerId ? { buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex") } : {}),
            network: TESTNET, transactionHash: expectedTransactionHash, buyer: record.prepared.review.sender,
            seller: record.prepared.review.recipient, sponsor: record.prepared.review.sponsor,
            amountMicroCcd: record.prepared.review.amountMicroCcd, asset: "CCD", chainReadbackVerified: true,
            note: "The seller response failed while reading or processing, but the buyer independently verified the finalized transfer. Fulfilment remains unconfirmed; do not pay again or infer content delivery." });
        } catch { /* Do not turn an audit write failure into a success claim. */ }
        return {
          status: "settlement_verified_fulfillment_unconfirmed",
          message: "The exact payment is finalized on Testnet, but the seller response could not be verified. Do not pay again; reconcile fulfilment with the seller.",
          transaction: expectedTransactionHash,
        };
      }
      if (dispatchIntent) paymentState.updateBuyerIntent(dispatchIntent.id, "settlement_unknown", { chainReadbackVerified: false });
      try {
        appendAudit({ status: "settlement_unresolved", ...(dispatchIntent ? { parentId: dispatchIntent.id } : {}), quoteId: record.quoteId, signingDigest, network: TESTNET,
          ...(ownerId ? { buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex") } : {}),
          ...(expectedTransactionHash ? { transactionHash: expectedTransactionHash } : {}),
          amountMicroCcd: record.prepared.review.amountMicroCcd, seller: record.prepared.review.recipient,
          note: `The payment request began, but no matching finalized transfer was verified (${chainVerification.reason || "chain_state_unavailable"}). No success receipt was recorded; read-only reconciliation is required before another attempt.` });
      } catch { /* The user still receives the fail-closed unresolved state. */ }
      return { status: "settlement_unresolved", ...(expectedTransactionHash ? { transaction: expectedTransactionHash } : {}), message: "The payment request may have reached the seller, but its outcome could not be confirmed. No success receipt was recorded. Do not retry; inspect Concordium Testnet and seller settlement state first." };
    }
    return { status: "settlement_failed", message: error.message || "Purchase stopped before a payment request was sent. Do not retry this approval." };
  } finally {
    preparedReviews.delete(approvalId);
    releaseBuyerSettlementLock();
  }
}
