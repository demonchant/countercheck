import { createHash } from "node:crypto";
import * as SDK from "@concordium/web-sdk";

const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";

export function expectedSellerPayment(paymentPayload, { network = TESTNET, recipient, sponsor, amountMicroCcd = "1000000" } = {}) {
  try {
    if (network !== TESTNET || paymentPayload?.x402Version !== 2) return null;
    const signed = paymentPayload?.payload?.signedTransaction;
    const transaction = SDK.Transaction.signableFromJSON(signed);
    const header = transaction.header;
    const transfer = transaction.payload;
    const sender = header.sender.toString();
    const payTo = transfer.type === SDK.AccountTransactionType.Transfer ? transfer.toAddress.toString() : "";
    const feePayer = header.sponsor?.account?.toString() || "";
    const amount = SDK.CcdAmount.toMicroCcd(transfer.amount).toString();
    if (transaction.version !== 1 || !sender || payTo !== recipient || feePayer !== sponsor
      || transfer.type !== SDK.AccountTransactionType.Transfer || amount !== amountMicroCcd) return null;
    const transactionHash = Buffer.from(SDK.Transaction.getAccountTransactionHash(SDK.Transaction.finalize(transaction))).toString("hex");
    return { network, transactionHash, sender, recipient: payTo, sponsor: feePayer, amountMicroCcd: amount, asset: "CCD" };
  } catch { return null; }
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function digestJson(value) { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }

export function verifyDeliveryReceipt({ content, receipt, expected }) {
  if (typeof content !== "string" || !receipt || typeof receipt !== "object" || !expected) return false;
  const fields = new Set(["version", "network", "transactionHash", "sender", "buyer", "recipient", "sponsor", "amountMicroCcd", "asset", "blockHash", "requestDigest", "buyerBadge", "sellerBadge", "sellerWallet", "contentSha256", "issuedAt", "receiptDigest"]);
  if (Object.keys(receipt).length !== fields.size || Object.keys(receipt).some((key) => !fields.has(key))) return false;
  try { if (new Date(receipt.issuedAt).toISOString() !== receipt.issuedAt) return false; }
  catch { return false; }
  const { receiptDigest, ...unsigned } = receipt;
  return receipt.version === 1
    && receipt.network === expected.network
    && receipt.transactionHash === expected.transactionHash
    && receipt.sender === expected.sender
    && receipt.recipient === expected.recipient
    && receipt.sponsor === expected.sponsor
    && receipt.amountMicroCcd === expected.amountMicroCcd
    && receipt.requestDigest === expected.requestDigest
    && receipt.buyerBadge === expected.buyerBadge
    && receipt.buyer === expected.sender
    && receipt.blockHash === expected.blockHash
    && receipt.sellerBadge === expected.sellerBadge
    && receipt.sellerWallet === expected.sellerWallet
    && receipt.sellerWallet === expected.recipient
    && receipt.asset === "CCD"
    && receipt.contentSha256 === createHash("sha256").update(content).digest("hex")
    && receiptDigest === digestJson(unsigned);
}

/** Idempotent seller saga. Unknown outcomes are quarantined; only finalized evidence releases bytes. */
export function createSellerFulfillment({ store, verifySettlement, recoverSettlement, now = () => new Date().toISOString() }) {
  if (!store || typeof store.claimSellerFulfillment !== "function" || typeof verifySettlement !== "function" || typeof recoverSettlement !== "function") {
    throw new TypeError("Seller fulfilment requires durable state and independent settlement/finality readers.");
  }
  return async function fulfill({ requestDigest, metadata, paymentPayload, settle, content, identity }) {
    if (typeof settle !== "function" || typeof content !== "string") throw new TypeError("A seller settlement operation and exact content are required.");
    if (!identity?.buyerBadge || !identity?.sellerBadge || !identity?.sellerWallet) throw new TypeError("Verified buyer and seller Registry identities are required for a delivery receipt.");
    const claim = store.claimSellerFulfillment(requestDigest, metadata);
    if (!claim.claimed) {
      if (claim.state === "settlement_verified_ready" && typeof claim.record?.content === "string" && claim.record.receipt) {
        return { status: "ready_to_deliver", content: claim.record.content, receipt: claim.record.receipt, replayed: true };
      }
      let evidence;
      try { evidence = await recoverSettlement(claim.record?.metadata || metadata); }
      catch { evidence = null; }
      if (evidence?.status !== "verified") return { status: "recovery_required", content: null, receipt: null };
      const saved = persistArtifact({ requestDigest, content, identity, evidence });
      return saved
        ? { status: "ready_to_deliver", content: saved.content, receipt: saved.receipt, replayed: true, recovered: true }
        : { status: "recovery_required", content: null, receipt: null };
    }
    try {
      const settlement = await settle();
      const evidence = settlement?.success === true ? await verifySettlement(settlement, paymentPayload, metadata) : null;
      if (evidence?.status !== "verified") {
        store.updateSellerFulfillment(requestDigest, "settlement_unknown", { outcome: evidence?.status || "settlement_failed" });
        return { status: "settlement_unverified", content: null, receipt: null };
      }
      const saved = persistArtifact({ requestDigest, content, identity, evidence });
      if (!saved) return { status: "recovery_required", content: null, receipt: null };
      return { status: "ready_to_deliver", content: saved.content, receipt: saved.receipt, replayed: false };
    } catch {
      // A throw can occur after the facilitator submitted. Keep the unique claim and never resubmit.
      return { status: "recovery_required", content: null, receipt: null };
    }

    function persistArtifact({ requestDigest, content, identity, evidence }) {
      const receipt = {
        version: 1, network: evidence.network, transactionHash: evidence.transactionHash,
        sender: evidence.sender, buyer: evidence.sender, recipient: evidence.recipient,
        sponsor: evidence.sponsor, amountMicroCcd: evidence.amountMicroCcd, asset: "CCD",
        blockHash: evidence.blockHash, requestDigest: requestDigest.toLowerCase(),
        buyerBadge: identity.buyerBadge, sellerBadge: identity.sellerBadge, sellerWallet: identity.sellerWallet,
        contentSha256: createHash("sha256").update(content).digest("hex"), issuedAt: now(),
      };
      receipt.receiptDigest = digestJson(receipt);
      return store.updateSellerFulfillment(requestDigest, "settlement_verified_ready", { content, receipt, chainVerification: evidence });
    }
  };
}
