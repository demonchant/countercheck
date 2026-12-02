import { timingSafeEqual } from "node:crypto";

function send(response, status, headers, body) {
  response.writeHead(status, { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  response.end(JSON.stringify(body ?? {}));
}

async function readBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("request_too_large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function authorized(request, token) {
  const header = request.headers.authorization;
  const match = typeof header === "string" ? /^Bearer ([^\s]+)$/u.exec(header) : null;
  if (!match || typeof token !== "string" || token.length < 32) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** HTTP boundary for read-only recovery. The injected fulfillment coordinator must never submit settlement here. */
export function createSellerRecoveryRoute({ store, fulfill, recoveryToken, verifyIdentity, content, identity, getSignedReceipt = () => null }) {
  if (!store || typeof store.getSellerFulfillment !== "function" || typeof fulfill !== "function"
    || typeof verifyIdentity !== "function" || typeof content !== "string" || !identity?.buyerBadge
    || !identity?.sellerBadge || !identity?.sellerWallet) {
    throw new TypeError("Seller recovery requires durable state, verified identity checks and a fulfilment coordinator.");
  }
  return async function handleSellerRecovery(request, response, pathname) {
    if (pathname !== "/fulfillment/recover") return false;
    if (request.method !== "POST") {
      send(response, 405, { allow: "POST", "content-type": "application/json; charset=utf-8" }, { error: "method_not_allowed" });
      return true;
    }
    if (!authorized(request, recoveryToken)) {
      send(response, 401, { "content-type": "application/json; charset=utf-8" }, { error: "unauthorized" });
      return true;
    }
    let body;
    try { body = await readBody(request, 1024); }
    catch {
      send(response, 400, { "content-type": "application/json; charset=utf-8" }, { error: "invalid_request" });
      return true;
    }
    if (!/^[0-9a-f]{64}$/iu.test(body?.requestDigest || "")) {
      send(response, 400, { "content-type": "application/json; charset=utf-8" }, { error: "invalid_request_digest" });
      return true;
    }
    const requestDigest = body.requestDigest.toLowerCase();
    const stored = store.getSellerFulfillment(requestDigest);
    if (!stored) {
      send(response, 404, { "content-type": "application/json; charset=utf-8" }, { error: "fulfillment_not_found" });
      return true;
    }
    let verifiedIdentity;
    try { verifiedIdentity = await verifyIdentity(stored.metadata?.sender); }
    catch {
      send(response, 503, { "content-type": "application/json; charset=utf-8" }, { error: "registry_identity_unavailable" });
      return true;
    }
    if (verifiedIdentity?.buyer?.status !== "verified" || verifiedIdentity?.seller?.status !== "verified") {
      send(response, 403, { "content-type": "application/json; charset=utf-8" }, { error: "registry_identity_unverified" });
      return true;
    }
    let recovered;
    try {
      recovered = await fulfill({
        requestDigest,
        metadata: stored.metadata,
        content,
        identity,
        settle: async () => { throw new Error("Recovery never submits settlement."); },
      });
    } catch {
      send(response, 409, { "content-type": "application/json; charset=utf-8" }, { error: "settlement_not_finalized_or_mismatched" });
      return true;
    }
    if (recovered.status !== "ready_to_deliver") {
      send(response, 409, { "content-type": "application/json; charset=utf-8" }, { error: "settlement_not_finalized_or_mismatched" });
      return true;
    }
    const paymentResponse = Buffer.from(JSON.stringify({
      success: true, network: recovered.receipt.network, transaction: recovered.receipt.transactionHash,
    })).toString("base64");
    const signed = getSignedReceipt(requestDigest);
    const deliveryReceipt = signed ? {
      version: 1, signerAccount: signed.signerAccount, receipt: recovered.receipt, signature: signed.signature,
    } : recovered.receipt;
    response.writeHead(200, {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-type": "application/json; charset=utf-8",
      "payment-response": paymentResponse,
      "x-countercheck-delivery-receipt": Buffer.from(JSON.stringify(deliveryReceipt)).toString("base64url"),
      "x-countercheck-fulfillment-replay": "true",
    });
    response.end(recovered.content);
    return true;
  };
}

/** Validate immutable seller intent terms before querying the fixed-chain finality reader. */
export async function verifyStoredSellerSettlement(metadata, expected, readFinalized) {
  if (!metadata || metadata.network !== expected.network || metadata.recipient !== expected.recipient
    || metadata.sponsor !== expected.sponsor || metadata.amountMicroCcd !== expected.amountMicroCcd
    || metadata.asset !== "CCD" || !/^[0-9a-f]{64}$/iu.test(metadata.transactionHash || "")
    || !metadata.sender || typeof readFinalized !== "function") return { status: "mismatch" };
  let evidence;
  try { evidence = await readFinalized(metadata); }
  catch { return { status: "unresolved" }; }
  if (evidence?.status !== "verified" || evidence.network !== expected.network
    || evidence.transactionHash?.toLowerCase() !== metadata.transactionHash.toLowerCase()
    || evidence.sender !== metadata.sender || evidence.recipient !== expected.recipient
    || evidence.sponsor !== expected.sponsor || evidence.amountMicroCcd !== expected.amountMicroCcd
    || !evidence.blockHash) return { status: evidence?.status === "unresolved" ? "unresolved" : "mismatch" };
  return evidence;
}
