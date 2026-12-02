import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { x402HTTPResourceServer } from "@x402/core/http";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import * as SDK from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { getConcordiumGrpcUrl, parseGrpcUrl } from "@x402/concordium";
import { resolveFacilitatorUrl, resolveSellerResourceUrl, sellerListenConfig } from "./seller-resource-config.mjs";
import { createChallengeOnlyFacilitator, hasPaymentAuthorization } from "./seller-challenge-only.mjs";
import { createA2AJsonRpcHandler } from "./a2a-agent.mjs";
import { createCountercheckAgentCards } from "./a2a-agent-card.mjs";
import { COUNTERCHECK_PAID_RESOURCE } from "./fulfillment-contract.mjs";
import { readFinalizedPayment } from "./finalized-payment.mjs";
import { createPaymentStateStore } from "./payment-state-store.mjs";
import { createSellerFulfillment, digestJson, expectedSellerPayment } from "./seller-fulfillment.mjs";
import { createSellerRecoveryRoute, verifyStoredSellerSettlement } from "./seller-recovery-route.mjs";
import { createSellerReceiptSignatureRoute } from "./seller-receipt-signature-route.mjs";
import { assertSellerSettlementDeployment } from "./payment-deployment-guards.mjs";

const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const MAX_PAYMENT_MICROCCD = "1000000";
const allowedEnv = new Set([
  "SELLER_RESOURCE_ENABLED", "SELLER_RESOURCE_HOST", "SELLER_RESOURCE_PORT",
  "SELLER_RESOURCE_PUBLIC_URL", "SELLER_CHALLENGE_ONLY",
  "SELLER_PAY_TO", "CCD_FACILITATOR_ADDRESS", "FACILITATOR_API_TOKEN", "FACILITATOR_URL", "FACILITATOR_SETTLEMENT_ENABLED", "CONCORDIUM_NETWORK", "PAYMENT_STATE_PATH",
  "SELLER_RECOVERY_TOKEN",
]);

function loadSellerEnv() {
  try {
    const contents = readFileSync(new URL("../.env", import.meta.url), "utf8");
    for (const line of contents.split(/\r?\n/u)) {
      const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u);
      if (!match || !allowedEnv.has(match[1]) || match[1] in process.env) continue;
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/u, "$2");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

process.env.CCD_PRIVATE_KEY = "";
process.env.CCD_FACILITATOR_PRIVATE_KEY = "";
loadSellerEnv();
const [{ inspectBadge }, { createQuote, parseChallenge }, { config: buyerConfig }] = await Promise.all([
  import("./registry.mjs"),
  import("./payment.mjs"),
  import("./config.mjs"),
]);

const enabled = process.env.SELLER_RESOURCE_ENABLED === "true";
if (process.env.SELLER_RESOURCE_ENABLED !== undefined && !["true", "false"].includes(process.env.SELLER_RESOURCE_ENABLED)) {
  throw new Error("SELLER_RESOURCE_ENABLED must be true or false");
}
if (!enabled) throw new Error("Seller resource is disabled. Enable SELLER_RESOURCE_ENABLED only for an explicitly approved local Testnet run.");
const challengeOnly = process.env.SELLER_CHALLENGE_ONLY === "true";
if (process.env.SELLER_CHALLENGE_ONLY !== undefined && !["true", "false"].includes(process.env.SELLER_CHALLENGE_ONLY)) {
  throw new Error("SELLER_CHALLENGE_ONLY must be true or false");
}
if (process.env.FACILITATOR_SETTLEMENT_ENABLED !== undefined && !["true", "false"].includes(process.env.FACILITATOR_SETTLEMENT_ENABLED)) {
  throw new Error("FACILITATOR_SETTLEMENT_ENABLED must be true or false");
}
const renderRuntime = process.env.RENDER === "true";
const { host, port } = sellerListenConfig({
  render: renderRuntime,
  configuredHost: process.env.SELLER_RESOURCE_HOST,
  configuredPort: process.env.SELLER_RESOURCE_PORT,
  platformPort: process.env.PORT,
});
if ((process.env.CONCORDIUM_NETWORK || TESTNET) !== TESTNET) throw new Error("Seller resource is Testnet-only");
const payTo = process.env.SELLER_PAY_TO || "";
const sponsor = process.env.CCD_FACILITATOR_ADDRESS || "";
const token = process.env.FACILITATOR_API_TOKEN || "";
const recoveryToken = process.env.SELLER_RECOVERY_TOKEN || "";
const settlementEnabled = process.env.FACILITATOR_SETTLEMENT_ENABLED === "true";
assertSellerSettlementDeployment({
  settlementEnabled, challengeOnly, render: renderRuntime,
  paymentStatePath: process.env.PAYMENT_STATE_PATH || "", recoveryToken,
});
if (!payTo || !sponsor || (!challengeOnly && token.length < 32)) {
  throw new Error("Seller resource requires SELLER_PAY_TO and CCD_FACILITATOR_ADDRESS, plus FACILITATOR_API_TOKEN outside challenge-only mode.");
}
const facilitatorUrl = challengeOnly ? "" : resolveFacilitatorUrl(process.env.FACILITATOR_URL || "", { render: renderRuntime });
try { SDK.AccountAddress.fromBase58(payTo); SDK.AccountAddress.fromBase58(sponsor); }
catch { throw new Error("Seller payee and sponsor must be valid Concordium account addresses"); }

const auth = { authorization: `Bearer ${token}` };
const facilitator = challengeOnly
  ? createChallengeOnlyFacilitator({ network: TESTNET, sponsorAddress: sponsor })
  : new HTTPFacilitatorClient({
    url: facilitatorUrl,
    timeoutMs: 90_000,
    createAuthHeaders: async () => ({ verify: auth, settle: auth, supported: auth }),
  });
const resource = new x402ResourceServer(facilitator)
  .register(TESTNET, new ExactConcordiumScheme());
const resourceUrl = resolveSellerResourceUrl({
  publicUrl: process.env.SELLER_RESOURCE_PUBLIC_URL || "",
  renderExternalUrl: renderRuntime ? process.env.RENDER_EXTERNAL_URL || "" : "",
  port,
});
const discoveryCards = createCountercheckAgentCards(resourceUrl);
const sellerState = createPaymentStateStore(process.env.PAYMENT_STATE_PATH || "./data/seller-payment-state.sqlite");
const [grpcHost, grpcPort] = parseGrpcUrl(getConcordiumGrpcUrl(TESTNET));
const grpc = new ConcordiumGRPCNodeClient(grpcHost, grpcPort, credentials.createSsl());
const fulfill = createSellerFulfillment({
  store: sellerState,
  verifySettlement: async (settlement, paymentPayload, metadata) => {
    const transaction = settlementTransaction(settlement);
    const expected = expectedSellerPayment(paymentPayload, { network: TESTNET, recipient: payTo, sponsor, amountMicroCcd: MAX_PAYMENT_MICROCCD });
    if (!settlement?.success || settlement.network !== TESTNET || !expected || transaction !== expected.transactionHash
      || expected.transactionHash !== metadata?.transactionHash || expected.sender !== metadata?.sender) return { status: "mismatch" };
    const result = await readFinalizedPayment(grpc, expected);
    return result.status === "verified" ? { ...result, network: TESTNET } : result;
  },
  recoverSettlement: async (metadata) => {
    return verifyStoredSellerSettlement(metadata, {
      network: TESTNET, recipient: payTo, sponsor, amountMicroCcd: MAX_PAYMENT_MICROCCD,
    }, async (expected) => {
      const result = await readFinalizedPayment(grpc, expected);
      return result.status === "verified" ? { ...result, network: TESTNET } : result;
    });
  },
});
const httpResource = new x402HTTPResourceServer(resource, {
  "GET /resource": {
    accepts: {
      scheme: "exact",
      network: TESTNET,
      payTo,
      price: { amount: MAX_PAYMENT_MICROCCD, asset: "CCD" },
      maxTimeoutSeconds: 60,
    },
    resource: resourceUrl,
    description: challengeOnly
      ? "Countercheck Testnet x402 v2 challenge (1 CCD); paid fulfillment is disabled."
      : "Countercheck Testnet resource (1 CCD)",
    mimeType: "application/json",
    unpaidResponseBody: async () => ({ contentType: "application/json", body: { error: "payment_required" } }),
  },
});

async function verifyCounterparties() {
  const missing = [
    !buyerConfig.buyerBadge && "BUYER_BADGE",
    !buyerConfig.sellerBadge && "SELLER_BADGE",
    !buyerConfig.accountAddress && "CCD_ACCOUNT_ADDRESS",
    !buyerConfig.sellerPayTo && "SELLER_PAY_TO",
  ].filter(Boolean);
  if (missing.length) return { status: "blocked", missing };
  const [buyer, seller] = await Promise.all([
    inspectBadge(buyerConfig.buyerBadge, buyerConfig.accountAddress),
    inspectBadge(buyerConfig.sellerBadge, buyerConfig.sellerPayTo, { expectedResourceUrl: buyerConfig.sellerResourceUrl }),
  ]);
  return { status: buyer.status === "verified" && seller.status === "verified" ? "verified" : "blocked", network: TESTNET, buyer, seller };
}

async function getSellerOffer() {
  const response = await fetch(resourceUrl, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  const checked = parseChallenge(response, {
    network: TESTNET,
    asset: "CCD",
    sellerPayTo: payTo,
    sponsorAddress: sponsor,
    maxSpendMicroCcd: MAX_PAYMENT_MICROCCD,
  });
  await response.body?.cancel();
  if (checked.error) return { status: "unavailable", message: checked.error };
  return {
    status: "challenge_available",
    resourceUrl,
    payment: checked.summary,
    paidFulfillmentAvailable: false,
    message: "This reports a live x402 challenge. It does not authorize or claim a completed payment.",
  };
}

const cardFile = (name) => new URL(`../agent-cards/${name}`, import.meta.url);
const buyerA2A = createA2AJsonRpcHandler({
  cardPath: cardFile("countercheck-buyer-1147.json"),
  actions: {
    verify_counterparties: verifyCounterparties,
    request_purchase_quote: createQuote,
  },
});
const sellerA2A = createA2AJsonRpcHandler({
  cardPath: cardFile("countercheck-seller-1146.json"),
  actions: { get_x402_offer: getSellerOffer },
});

function requestAdapter(request, url) {
  return {
    getHeader(name) {
      const value = request.headers[name.toLowerCase()];
      return Array.isArray(value) ? value.join(", ") : value;
    },
    getMethod: () => request.method || "GET",
    getPath: () => url.pathname,
    getUrl: () => resourceUrl,
    getAcceptHeader: () => String(request.headers.accept || ""),
    getUserAgent: () => String(request.headers["user-agent"] || ""),
    getBody: () => undefined,
  };
}

function send(response, status, headers, body) {
  response.writeHead(status, { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  if (typeof body === "string" || Buffer.isBuffer(body)) response.end(body);
  else response.end(JSON.stringify(body ?? {}));
}

function settlementTransaction(settlement) {
  const headers = [settlement?.headers, settlement?.response?.headers].filter(Boolean);
  for (const source of headers) {
    const encoded = typeof source.get === "function"
      ? source.get("payment-response") || source.get("x-payment-response")
      : source["payment-response"] || source["PAYMENT-RESPONSE"] || source["x-payment-response"] || source["X-PAYMENT-RESPONSE"];
    if (!encoded || typeof encoded !== "string" || encoded.length > 8192) continue;
    for (const candidate of [encoded, Buffer.from(encoded, "base64url").toString("utf8"), Buffer.from(encoded, "base64").toString("utf8")]) {
      try {
        const result = JSON.parse(candidate);
        if (result.success === true && result.network === TESTNET && typeof result.transaction === "string"
          && /^(?:0x)?[0-9a-f]{64}$/iu.test(result.transaction)) return result.transaction.replace(/^0x/iu, "").toLowerCase();
      } catch { /* Try supported header encoding. */ }
    }
  }
  if (settlement?.success === true && settlement.network === TESTNET && typeof settlement.transaction === "string"
    && /^(?:0x)?[0-9a-f]{64}$/iu.test(settlement.transaction)) return settlement.transaction.replace(/^0x/iu, "").toLowerCase();
  return null;
}

function parsePaymentSignatureHeader(request) {
  const encoded = request.headers["payment-signature"];
  if (typeof encoded !== "string" || encoded.length > 32_768 || !/^[A-Za-z0-9+/_=-]+$/u.test(encoded)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    if (payload?.x402Version !== 2 || !payload.payload || typeof payload.payload !== "object") return null;
    return payload;
  } catch { return null; }
}

function sendReadyArtifact(response, content, receipt, replayed, requestDigest) {
  const paymentResponse = Buffer.from(JSON.stringify({ success: true, network: receipt.network, transaction: receipt.transactionHash })).toString("base64");
  const signature = sellerState.getSellerReceiptSignature(requestDigest);
  const deliveryReceipt = signature ? { version: 1, signerAccount: signature.signerAccount, receipt, signature: signature.signature } : receipt;
  const receiptHeader = Buffer.from(JSON.stringify(deliveryReceipt)).toString("base64url");
  return send(response, 200, {
    "content-type": "application/json; charset=utf-8",
    "payment-response": paymentResponse,
    "x-countercheck-delivery-receipt": receiptHeader,
    "x-countercheck-fulfillment-replay": replayed ? "true" : "false",
  }, content);
}

async function verifyDeliveryIdentity(sender) {
  if (!sender || sender !== buyerConfig.accountAddress || !buyerConfig.buyerBadge || !buyerConfig.sellerBadge) {
    return { buyer: { status: "blocked" }, seller: { status: "blocked" } };
  }
  const [buyer, seller] = await Promise.all([
    inspectBadge(buyerConfig.buyerBadge, sender),
    inspectBadge(buyerConfig.sellerBadge, payTo, { expectedResourceUrl: resourceUrl }),
  ]);
  return { buyer, seller };
}

const sellerRecovery = createSellerRecoveryRoute({
  store: sellerState,
  fulfill,
  recoveryToken,
  verifyIdentity: verifyDeliveryIdentity,
  content: JSON.stringify(COUNTERCHECK_PAID_RESOURCE),
  identity: { buyerBadge: buyerConfig.buyerBadge, sellerBadge: buyerConfig.sellerBadge, sellerWallet: payTo },
  getSignedReceipt: (requestDigest) => sellerState.getSellerReceiptSignature(requestDigest),
});
const sellerReceiptSignatures = createSellerReceiptSignatureRoute({
  store: sellerState,
  verifyIdentity: verifyDeliveryIdentity,
  getAccountInfo: (address) => grpc.getAccountInfo(SDK.AccountAddress.fromBase58(address)),
  readFinalized: (metadata) => readFinalizedPayment(grpc, metadata),
});

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", resourceUrl);
  if (request.method === "GET" && url.pathname === "/seller-signing") {
    return send(response, 200, { "content-type": "text/html; charset=utf-8" }, readFileSync(new URL("../public/seller-signing.html", import.meta.url)));
  }
  if (request.method === "GET" && url.pathname === "/seller-signing.bundle.js") {
    return send(response, 200, { "content-type": "text/javascript; charset=utf-8" }, readFileSync(new URL("../public/seller-signing.bundle.js", import.meta.url)));
  }
  if (request.method === "GET" && discoveryCards[url.pathname]) {
    return send(response, 200, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" }, discoveryCards[url.pathname]);
  }
  if (url.pathname === "/a2a/buyer/v1" || url.pathname === "/a2a/seller/v1") {
    if (request.method === "OPTIONS" || request.method === "POST") {
      return (url.pathname === "/a2a/buyer/v1" ? buyerA2A : sellerA2A)(request, response);
    }
    return send(response, 405, { allow: "POST, OPTIONS", "content-type": "application/json; charset=utf-8" }, { error: "method_not_allowed" });
  }
  if (await sellerRecovery(request, response, url.pathname)) return;
  if (await sellerReceiptSignatures(request, response, url.pathname)) return;
  if (request.method === "GET" && url.pathname === "/healthz") {
    if (renderRuntime) return send(response, 404, { "content-type": "application/json; charset=utf-8" }, { error: "not_found" });
    return send(response, 200, { "content-type": "application/json; charset=utf-8" }, {
      ok: true,
      network: TESTNET,
      resource: resourceUrl,
      amountMicroCcd: MAX_PAYMENT_MICROCCD,
      settlementEnabled: !challengeOnly && process.env.FACILITATOR_SETTLEMENT_ENABLED === "true",
      paidFulfillmentAvailable: false,
      note: "Local configuration only; fetch /resource for the live x402 challenge.",
    });
  }
  if (url.pathname !== "/resource") return send(response, 404, { "content-type": "application/json; charset=utf-8" }, { error: "not_found" });
  if (request.method !== "GET") return send(response, 405, { allow: "GET", "content-type": "application/json; charset=utf-8" }, { error: "method_not_allowed" });
  if (challengeOnly && hasPaymentAuthorization(request.headers)) {
    return send(response, 503, { "content-type": "application/json; charset=utf-8" }, {
      error: "settlement_unavailable",
      paidFulfillmentAvailable: false,
    });
  }

  const incomingPaymentPayload = parsePaymentSignatureHeader(request);
  if (!challengeOnly && process.env.FACILITATOR_SETTLEMENT_ENABLED === "true") {
    if (incomingPaymentPayload) {
      const priorDigest = digestJson(incomingPaymentPayload);
      const prior = sellerState.getSellerFulfillment(priorDigest);
      if (prior) {
        const priorSender = incomingPaymentPayload?.payload?.signedTransaction?.header?.sender;
        const identity = await verifyDeliveryIdentity(priorSender);
        if (identity.buyer.status !== "verified" || identity.seller.status !== "verified") {
          return send(response, 403, { "content-type": "application/json; charset=utf-8" }, { error: "registry_identity_unverified" });
        }
        const recovered = await fulfill({
          requestDigest: priorDigest, metadata: prior.metadata, content: JSON.stringify(COUNTERCHECK_PAID_RESOURCE),
          identity: { buyerBadge: buyerConfig.buyerBadge, sellerBadge: buyerConfig.sellerBadge, sellerWallet: payTo },
          settle: async () => { throw new Error("A replay cannot resubmit settlement."); },
        });
        if (recovered.status === "ready_to_deliver") return sendReadyArtifact(response, recovered.content, recovered.receipt, true, priorDigest);
        return send(response, 503, { "content-type": "application/json; charset=utf-8" }, { error: "fulfillment_recovery_pending", paidFulfillmentAvailable: false });
      }
    }
  }

  try {
    const context = { adapter: requestAdapter(request, url), path: url.pathname, method: request.method };
    const processed = await httpResource.processHTTPRequest(context);
    if (processed.type === "payment-error") {
      return send(response, processed.response.status, processed.response.headers, processed.response.body);
    }
    if (processed.type === "no-payment-required") {
      return send(response, 403, { "content-type": "application/json; charset=utf-8" }, { error: "payment_flow_required" });
    }

    const sender = processed.paymentPayload?.payload?.signedTransaction?.header?.sender;
    const identity = await verifyDeliveryIdentity(sender);
    if (identity.buyer.status !== "verified" || identity.seller.status !== "verified") {
      return send(response, 403, { "content-type": "application/json; charset=utf-8" }, { error: "registry_identity_unverified" });
    }

    if (challengeOnly || process.env.FACILITATOR_SETTLEMENT_ENABLED !== "true") {
      return send(response, 503, { "content-type": "application/json; charset=utf-8" }, { error: "settlement_unavailable", paidFulfillmentAvailable: false });
    }
    const requestDigest = digestJson(incomingPaymentPayload || processed.paymentPayload);
    const metadata = expectedSellerPayment(incomingPaymentPayload || processed.paymentPayload, {
      network: TESTNET, recipient: payTo, sponsor, amountMicroCcd: MAX_PAYMENT_MICROCCD,
    });
    if (!metadata) return send(response, 403, { "content-type": "application/json; charset=utf-8" }, { error: "payment_payload_policy_mismatch" });
    const content = JSON.stringify(COUNTERCHECK_PAID_RESOURCE);
    const result = await fulfill({
      requestDigest,
      paymentPayload: processed.paymentPayload,
      metadata,
      content,
      identity: { buyerBadge: buyerConfig.buyerBadge, sellerBadge: buyerConfig.sellerBadge, sellerWallet: payTo },
      settle: async () => {
        const responseBody = Buffer.from(content);
        return httpResource.processSettlement(
          processed.paymentPayload,
          processed.paymentRequirements,
          processed.declaredExtensions,
          { request: context, responseBody, responseHeaders: { "content-type": "application/json; charset=utf-8" } },
          undefined,
          processed.beforeHandlerSettlement,
        );
      },
    });
    if (result.status !== "ready_to_deliver") {
      return send(response, 503, { "content-type": "application/json; charset=utf-8" }, {
        error: result.status === "settlement_unverified" ? "settlement_unverified" : "fulfillment_recovery_required",
        paidFulfillmentAvailable: false,
      });
    }
    return sendReadyArtifact(response, result.content, result.receipt, result.replayed, requestDigest);
  } catch (error) {
    console.warn("x402 resource request failed; request and credential details were withheld.");
    return send(response, 503, { "content-type": "application/json; charset=utf-8" }, { error: "facilitator_unavailable_or_settlement_unresolved" });
  }
});

server.headersTimeout = 10_000;
server.requestTimeout = 100_000;
server.keepAliveTimeout = 5_000;
await httpResource.initialize();
server.listen(port, host, () => {
  console.log(`Countercheck x402 Testnet resource listening at ${resourceUrl}`);
  console.log(`Resource mode: ${challengeOnly ? "challenge-only; paid fulfillment disabled" : "facilitator-backed"}. No buyer or sponsor private keys are loaded by this process.`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
