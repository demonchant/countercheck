import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import "../src/node-crypto-shims.mjs";
import * as SDK from "@concordium/web-sdk";
import { getPublicKey } from "@concordium/web-sdk/shims/ed25519";
import { inspectFinalizedPayment, paidFulfillmentHasIndependentProof, readFinalizedPayment } from "../src/finalized-payment.mjs";
import { buildSponsoredTransferReview, TESTNET } from "../src/payment-transaction.mjs";
import { COUNTERCHECK_PAID_RESOURCE } from "../src/fulfillment-contract.mjs";
import { digestJson } from "../src/seller-fulfillment.mjs";
import { deliveryReceiptSigningMessage } from "../src/seller-receipt-signature.mjs";

const accountFixture = (byte) => SDK.AccountAddress.fromBuffer(new Uint8Array(32).fill(byte)).toString();
const expected = {
  network: TESTNET,
  transactionHash: "a".repeat(64),
  sender: accountFixture(1),
  recipient: accountFixture(2),
  sponsor: accountFixture(3),
  amountMicroCcd: "1000000",
};

function finalizedSummary(overrides = {}) {
  return {
    type: SDK.TransactionSummaryType.AccountTransaction,
    transactionType: SDK.TransactionKindString.Transfer,
    hash: SDK.TransactionHash.fromHexString(expected.transactionHash),
    sender: SDK.AccountAddress.fromBase58(expected.sender),
    sponsor: { sponsor: SDK.AccountAddress.fromBase58(expected.sponsor), cost: SDK.CcdAmount.fromMicroCcd(210n) },
    transfer: {
      tag: SDK.TransactionEventTag.Transferred,
      to: SDK.AccountAddress.fromBase58(expected.recipient),
      amount: SDK.CcdAmount.fromMicroCcd(1_000_000n),
    },
    ...overrides,
  };
}

test("buyer-side chain read-back accepts only the exact finalized sponsored CCD transfer", () => {
  const result = inspectFinalizedPayment({
    status: SDK.TransactionStatusEnum.Finalized,
    outcome: { blockHash: "finalized-block-fixture", summary: finalizedSummary() },
  }, expected);
  assert.equal(result.status, "verified");
  assert.equal(result.transactionHash, expected.transactionHash);
  assert.equal(result.sender, expected.sender);
  assert.equal(result.recipient, expected.recipient);
  assert.equal(result.sponsor, expected.sponsor);
  assert.equal(result.amountMicroCcd, "1000000");
});

test("seller success cannot replace a missing, pending, committed, or unknown chain read-back", () => {
  for (const status of [undefined, { status: SDK.TransactionStatusEnum.Received }, { status: SDK.TransactionStatusEnum.Committed },
    { status: SDK.TransactionStatusEnum.Finalized, outcome: { summary: null } }]) {
    assert.equal(inspectFinalizedPayment(status, expected).status, "unresolved");
  }
});

test("finalized transactions with the wrong hash, parties, amount, sponsor, or transaction type are rejected", () => {
  const cases = [
    finalizedSummary({ hash: SDK.TransactionHash.fromHexString("b".repeat(64)) }),
    finalizedSummary({ sender: SDK.AccountAddress.fromBase58(expected.recipient) }),
    finalizedSummary({ transfer: { ...finalizedSummary().transfer, to: SDK.AccountAddress.fromBase58(expected.sender) } }),
    finalizedSummary({ transfer: { ...finalizedSummary().transfer, amount: SDK.CcdAmount.fromMicroCcd(999_999n) } }),
    finalizedSummary({ sponsor: { sponsor: SDK.AccountAddress.fromBase58(expected.sender), cost: SDK.CcdAmount.fromMicroCcd(210n) } }),
    finalizedSummary({ transactionType: SDK.TransactionKindString.Failed }),
  ];
  for (const summary of cases) {
    const result = inspectFinalizedPayment({ status: SDK.TransactionStatusEnum.Finalized, outcome: { summary } }, expected);
    assert.equal(result.status, "mismatch");
    assert.ok(result.mismatches.length > 0);
  }
});

test("readFinalizedPayment queries the locally expected hash and fails closed on node errors", async () => {
  let observedHash;
  const result = await readFinalizedPayment({
    async getBlockItemStatus(hash) {
      observedHash = hash.toString();
      return { status: SDK.TransactionStatusEnum.Finalized, outcome: { summary: finalizedSummary() } };
    },
  }, expected);
  assert.equal(observedHash, expected.transactionHash);
  assert.equal(result.status, "verified");

  const unavailable = await readFinalizedPayment({ async getBlockItemStatus() { throw new Error("node unavailable"); } }, expected);
  assert.deepEqual(unavailable, { status: "unresolved", reason: "chain_read_unavailable" });
});

test("seller success headers alone cannot authorize a paid receipt", async () => {
  const sellerClaims = {
    httpStatus: 200,
    contentType: "application/json; charset=utf-8",
    settlement: { success: true },
    responseTransaction: expected.transactionHash,
    body: COUNTERCHECK_PAID_RESOURCE,
    expectedTransactionHash: expected.transactionHash,
  };
  assert.equal(await paidFulfillmentHasIndependentProof(sellerClaims), false);
  assert.equal(await paidFulfillmentHasIndependentProof({ ...sellerClaims, body: { paid: true, network: TESTNET } }), false);
  assert.equal(await paidFulfillmentHasIndependentProof({ ...sellerClaims, contentType: "text/plain" }), false);
  assert.equal(await paidFulfillmentHasIndependentProof({
    ...sellerClaims,
    chainVerification: { status: "unresolved", transactionHash: expected.transactionHash },
  }), false);
  assert.equal(await paidFulfillmentHasIndependentProof({
    ...sellerClaims,
    chainVerification: { status: "verified", transactionHash: "b".repeat(64) },
  }), false);
  assert.equal(await paidFulfillmentHasIndependentProof({
    ...sellerClaims,
    chainVerification: { status: "verified", transactionHash: expected.transactionHash },
  }), false);
  const requestDigest = "c".repeat(64);
  const receipt = {
    version: 1, network: TESTNET, transactionHash: expected.transactionHash,
    sender: expected.sender, buyer: expected.sender, recipient: expected.recipient, sponsor: expected.sponsor,
    amountMicroCcd: expected.amountMicroCcd, requestDigest, asset: "CCD",
    blockHash: "block", buyerBadge: "buyer-badge", sellerBadge: "badge", sellerWallet: expected.recipient,
    contentSha256: createHash("sha256").update(JSON.stringify(COUNTERCHECK_PAID_RESOURCE)).digest("hex"),
    issuedAt: "2026-12-01T00:00:00.000Z",
  };
  receipt.receiptDigest = digestJson(receipt);
  const signingKey = randomBytes(32).toString("hex");
  const signerAddress = SDK.AccountAddress.fromBase58(expected.recipient);
  const verifyKey = Buffer.from(await getPublicKey(Buffer.from(signingKey, "hex"))).toString("hex");
  const accountInfo = {
    accountAddress: signerAddress, accountThreshold: 1,
    accountCredentials: { 0: { version: 0, value: { type: "initial", contents: {
      regId: "f".repeat(64), credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey } } },
    } } } },
  };
  const signature = await SDK.signMessage(signerAddress, deliveryReceiptSigningMessage(receipt), SDK.buildBasicAccountSigner(signingKey));
  const verifiedReceipt = {
    ...sellerClaims,
    sellerReceipt: { version: 1, signerAccount: expected.recipient, receipt, signature },
    expectedPayment: { ...expected, asset: "CCD", requestDigest, blockHash: "block", buyerBadge: "buyer-badge", sellerBadge: "badge", sellerWallet: expected.recipient },
    chainVerification: { status: "verified", transactionHash: expected.transactionHash, sender: expected.sender, recipient: expected.recipient,
      sponsor: expected.sponsor, amountMicroCcd: expected.amountMicroCcd, blockHash: "block" },
    getSellerAccountInfo: async (address) => address === expected.recipient ? accountInfo : null,
    sellerIdentityVerification: { status: "verified", active: true, binding: { network: "testnet", badge: "badge", agentWallet: expected.recipient } },
  };
  assert.equal(await paidFulfillmentHasIndependentProof(verifiedReceipt), true);
  assert.equal(await paidFulfillmentHasIndependentProof({ ...verifiedReceipt, sellerReceipt: { ...receipt, recipient: expected.sender } }), false);
  assert.equal(await paidFulfillmentHasIndependentProof({ ...verifiedReceipt, sellerReceipt: { ...verifiedReceipt.sellerReceipt, receipt: { ...receipt, contentSha256: "f".repeat(64) } } }), false);
});

test("Concordium SDK computes the expected hash from the exact signed transaction", async () => {
  const prepared = buildSponsoredTransferReview({
    network: TESTNET,
    sender: expected.sender,
    recipient: expected.recipient,
    sponsor: expected.sponsor,
    amountMicroCcd: expected.amountMicroCcd,
    asset: "CCD",
    nonce: SDK.SequenceNumber.create(8n),
    expiry: SDK.TransactionExpiry.fromEpochSeconds(Math.floor(Date.now() / 1000) + 60),
    chainParameters: {
      euroPerEnergy: { numerator: 1n, denominator: 50_000n },
      microGTUPerEuro: { numerator: 1_000_000n, denominator: 1n },
    },
  });
  const signed = await SDK.Transaction.sign(prepared.signable, SDK.buildBasicAccountSigner(randomBytes(32).toString("hex")));
  const hash = Buffer.from(SDK.Transaction.getAccountTransactionHash(SDK.Transaction.finalize(signed))).toString("hex");
  assert.match(hash, /^[0-9a-f]{64}$/u);
  assert.equal(inspectFinalizedPayment({ status: SDK.TransactionStatusEnum.Received }, { ...expected, transactionHash: hash }).status, "unresolved");
});
