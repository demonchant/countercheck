import { deliveryReceiptSigningMessage, verifySellerSignedDeliveryReceipt } from "./seller-receipt-signature.mjs";
import { createBoundedWindowLimiter } from "./bounded-rate-limit.mjs";

const jsonHeaders = { "cache-control": "no-store", "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" };
const digestPattern = /^\/fulfillment\/signatures\/([0-9a-f]{64})$/iu;

function send(response, status, body) {
  response.writeHead(status, jsonHeaders);
  response.end(JSON.stringify(body));
}

async function readSignatureBody(request) {
  if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) throw new Error("invalid_content_type");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new Error("request_too_large");
    chunks.push(Buffer.from(chunk));
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length !== 1
    || !body.signature || Array.isArray(body.signature) || typeof body.signature !== "object") throw new Error("invalid_signature");
  return body.signature;
}

function signingSummary(record) {
  return {
    requestDigest: record.requestDigest,
    transactionHash: record.receipt.transactionHash,
    amountMicroCcd: record.receipt.amountMicroCcd,
    sellerBadge: record.receipt.sellerBadge,
    signerAccount: record.receipt.sellerWallet,
    receiptDigest: record.receipt.receiptDigest,
    message: deliveryReceiptSigningMessage(record.receipt),
  };
}

/** Public read/sign/submit flow. Only a signature verified against the current Registry wallet can be stored. */
export function createSellerReceiptSignatureRoute({ store, verifyIdentity, getAccountInfo, readFinalized }) {
  if (!store || typeof store.getSellerFulfillment !== "function"
    || typeof store.listSellerReceiptsAwaitingSignature !== "function"
    || typeof store.addSellerReceiptSignature !== "function"
    || typeof verifyIdentity !== "function" || typeof getAccountInfo !== "function" || typeof readFinalized !== "function") {
    throw new TypeError("Seller receipt signing requires persistent fulfilment state, Registry verification and Concordium readers.");
  }
  const limiter = createBoundedWindowLimiter({ limit: 30, windowMs: 60_000, maxEntries: 1024 });

  return async function handleSellerReceiptSignature(request, response, pathname) {
    if (pathname.startsWith("/fulfillment/signatures/")) {
      const key = request.socket?.remoteAddress || "unknown";
      if (!limiter.allow(key)) {
        send(response, 429, { error: "rate_limited" });
        return true;
      }
    }
    if (pathname === "/fulfillment/signatures/pending" && request.method === "GET") {
      send(response, 200, { pending: store.listSellerReceiptsAwaitingSignature().map(signingSummary) });
      return true;
    }
    const match = pathname.match(digestPattern);
    if (!match) return false;
    const requestDigest = match[1].toLowerCase();
    const record = store.getSellerFulfillment(requestDigest);
    if (!record || record.state !== "settlement_verified_ready" || record.receipt?.requestDigest !== requestDigest) {
      send(response, 404, { error: "signature_request_not_found" });
      return true;
    }

    if (request.method === "GET") {
      const storedSignature = store.getSellerReceiptSignature(requestDigest);
      send(response, 200, {
        ...signingSummary(record),
        receipt: record.receipt,
        signed: Boolean(storedSignature),
      });
      return true;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { ...jsonHeaders, allow: "GET, POST" });
      response.end(JSON.stringify({ error: "method_not_allowed" }));
      return true;
    }

    let signature;
    try { signature = await readSignatureBody(request); }
    catch { send(response, 400, { error: "invalid_signature_request" }); return true; }
    try {
      const verified = await verifyIdentity(record.metadata?.sender);
      if (verified?.buyer?.status !== "verified" || verified?.seller?.status !== "verified"
        || verified.seller.active !== true
        || verified.seller.binding?.badge !== record.receipt.sellerBadge
        || verified.seller.binding?.agentWallet !== record.receipt.sellerWallet) {
        send(response, 403, { error: "registry_identity_unverified" });
        return true;
      }
      const finality = await readFinalized(record.metadata);
      if (finality?.status !== "verified" || finality.network !== record.receipt.network
        || finality.transactionHash !== record.receipt.transactionHash || finality.sender !== record.receipt.sender
        || finality.recipient !== record.receipt.recipient || finality.sponsor !== record.receipt.sponsor
        || finality.amountMicroCcd !== record.receipt.amountMicroCcd || finality.blockHash !== record.receipt.blockHash) {
        send(response, 409, { error: "settlement_not_finalized_or_mismatched" });
        return true;
      }
      const accountInfo = await getAccountInfo(record.receipt.sellerWallet);
      const envelope = {
        version: 1, signerAccount: record.receipt.sellerWallet, receipt: record.receipt, signature,
      };
      const expected = {
        ...record.metadata,
        asset: record.receipt.asset,
        requestDigest,
        buyerBadge: record.receipt.buyerBadge,
        sellerBadge: record.receipt.sellerBadge,
        sellerWallet: record.receipt.sellerWallet,
        blockHash: record.receipt.blockHash,
      };
      if (!await verifySellerSignedDeliveryReceipt({
        content: record.content, envelope, expected, accountInfo, sellerIdentityVerification: verified.seller,
      })) {
        send(response, 401, { error: "seller_signature_invalid" });
        return true;
      }
      const result = store.addSellerReceiptSignature(requestDigest, record.receipt.sellerWallet, signature);
      if (result.status === "not_signable") send(response, 409, { error: "signature_request_not_pending" });
      else if (result.status === "signature_conflict") send(response, 409, { error: "signature_already_recorded" });
      else send(response, 200, { status: result.status, receiptDigest: record.receipt.receiptDigest });
    } catch {
      send(response, 503, { error: "seller_signature_verification_unavailable" });
    }
    return true;
  };
}
