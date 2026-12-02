import { createHash } from "node:crypto";

const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const HASH = /^[0-9a-f]{64}$/u;

export function findBlockingPaymentIntent(records, ownerAuthorizationHash) {
  if (!Array.isArray(records)) throw new TypeError("A verified payment journal is required.");
  const intents = records.filter((record) => record.status === "settlement-dispatch-intent"
    && (!ownerAuthorizationHash || record.buyerAuthorizationHash === ownerAuthorizationHash));
  for (const intent of intents.reverse()) {
    const terminal = records.some((record) => record.parentId === intent.id && record.status === "paid_and_finalized");
    if (!terminal) return intent;
  }
  return null;
}

/** Read-only recovery: a chain match records settlement, never fulfilment. */
export function createPaymentRecovery({ getRecords, append, readFinalized, network = TESTNET }) {
  if (typeof getRecords !== "function" || typeof append !== "function" || typeof readFinalized !== "function") {
    throw new TypeError("Payment recovery requires a verified journal, append function, and chain reader.");
  }

  return async function reconcile(intentId, ownerId) {
    if (typeof intentId !== "string" || intentId.length > 64) return { status: "blocked", reason: "invalid_intent_id" };
    let records;
    try { records = getRecords(); }
    catch { return { status: "blocked", reason: "payment_journal_unavailable" }; }
    const intent = records.find((record) => record.id === intentId && record.status === "settlement-dispatch-intent");
    const ownerHash = ownerId ? createHash("sha256").update(ownerId).digest("hex") : undefined;
    if (!intent || (ownerId && intent.buyerAuthorizationHash !== ownerHash)
      || (network !== TESTNET) || intent.network !== TESTNET || !HASH.test(intent.transactionHash || "")
      || !intent.buyer || !intent.seller || !intent.sponsor || intent.amountMicroCcd !== "1000000" || intent.asset !== "CCD") {
      return { status: "blocked", reason: "payment_intent_not_recoverable" };
    }

    const priorOutcome = records.slice().reverse().find((record) => record.parentId === intent.id && [
      "paid_and_finalized", "payment_finalized_fulfillment_pending", "payment_finalized_fulfillment_unconfirmed",
    ].includes(record.status));
    if (priorOutcome?.status === "paid_and_finalized") return { status: "already_complete", recordId: priorOutcome.id };
    if (priorOutcome) return { status: "settlement_verified_fulfillment_unconfirmed", recordId: priorOutcome.id, transactionHash: intent.transactionHash };

    const expected = {
      network: TESTNET,
      transactionHash: intent.transactionHash,
      sender: intent.buyer,
      recipient: intent.seller,
      sponsor: intent.sponsor,
      amountMicroCcd: intent.amountMicroCcd,
    };
    let chain;
    try { chain = await readFinalized(expected); }
    catch { chain = { status: "unresolved", reason: "chain_read_unavailable" }; }

    if (chain?.status === "verified") {
      const record = append({
        status: "payment_finalized_fulfillment_unconfirmed",
        parentId: intent.id,
        transactionHash: intent.transactionHash,
        network: TESTNET,
        buyer: intent.buyer,
        seller: intent.seller,
        sponsor: intent.sponsor,
        amountMicroCcd: intent.amountMicroCcd,
        asset: "CCD",
        chainReadbackVerified: true,
        finality: "Buyer-side fixed Concordium Testnet gRPC read matched the finalized transfer. Paid fulfilment remains unconfirmed; this recovery action does not retry or release content.",
      });
      return { status: "settlement_verified_fulfillment_unconfirmed", recordId: record.id, transactionHash: intent.transactionHash };
    }

    return {
      status: chain?.status === "mismatch" ? "settlement_mismatch" : "settlement_unresolved",
      reason: chain?.reason || "transaction_not_finalized",
      transactionHash: intent.transactionHash,
    };
  };
}
