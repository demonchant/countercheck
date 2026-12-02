import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../src/node-crypto-shims.mjs";
import * as SDK from "@concordium/web-sdk";
import { buildSponsoredTransferReview, TESTNET } from "../src/payment-transaction.mjs";
import { createPaymentStateStore } from "../src/payment-state-store.mjs";
import { createSellerFulfillment, expectedSellerPayment, verifyDeliveryReceipt } from "../src/seller-fulfillment.mjs";

const identity = { buyerBadge: "registry-verified-buyer-badge", sellerBadge: "registry-verified-seller-badge", sellerWallet: "testnet-seller" };
const evidence = {
  status: "verified", network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", transactionHash: "a".repeat(64),
  sender: "testnet-buyer", recipient: "testnet-seller", sponsor: "testnet-sponsor", amountMicroCcd: "1000000", blockHash: "block-hash",
};
const metadata = { network: evidence.network, transactionHash: evidence.transactionHash, sender: evidence.sender, recipient: evidence.recipient, sponsor: evidence.sponsor, amountMicroCcd: evidence.amountMicroCcd, asset: "CCD" };
const testAccount = (byte) => SDK.AccountAddress.fromBuffer(new Uint8Array(32).fill(byte)).toString();
function setup(context) {
  const directory = mkdtempSync(join(tmpdir(), "countercheck-seller-db-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "fulfillment.sqlite");
  const store = createPaymentStateStore(path);
  return { directory, path, store };
}

test("finalized seller delivery is durably replayed with the same independently checkable receipt", async (context) => {
  const { path, store } = setup(context);
  let settlementCalls = 0;
  const fulfill = createSellerFulfillment({ store, verifySettlement: async () => evidence, recoverSettlement: async () => evidence, now: () => "2026-12-01T00:00:00.000Z" });
  const input = {
    requestDigest: "b".repeat(64), metadata, identity, content: '{"paid":true}',
    settle: async () => { settlementCalls += 1; return { success: true }; },
  };
  const first = await fulfill(input);
  assert.equal(first.status, "ready_to_deliver");
  assert.equal(first.replayed, false);
  assert.equal(verifyDeliveryReceipt({ content: first.content, receipt: first.receipt,
    expected: { ...evidence, asset: "CCD", requestDigest: input.requestDigest, buyerBadge: identity.buyerBadge, sellerBadge: identity.sellerBadge, sellerWallet: identity.sellerWallet } }), true);
  store.close();

  const restartedStore = createPaymentStateStore(path);
  const restarted = createSellerFulfillment({ store: restartedStore, verifySettlement: async () => assert.fail("replay must not settle again"), recoverSettlement: async () => evidence });
  const replay = await restarted({ ...input, settle: async () => { settlementCalls += 1; throw new Error("must not retry"); } });
  assert.equal(replay.status, "ready_to_deliver");
  assert.equal(replay.replayed, true);
  assert.equal(replay.content, first.content);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.equal(settlementCalls, 1);
  restartedStore.close();
});

test("seller derives the expected finalized transaction hash and fixed terms from the signed x402 payload", async () => {
  const prepared = buildSponsoredTransferReview({
    network: TESTNET, sender: testAccount(1),
    recipient: testAccount(2),
    sponsor: testAccount(3), amountMicroCcd: "1000000", asset: "CCD",
    nonce: SDK.SequenceNumber.create(8n), expiry: SDK.TransactionExpiry.fromEpochSeconds(Math.floor(Date.now() / 1000) + 60),
    chainParameters: { euroPerEnergy: { numerator: 1n, denominator: 50_000n }, microGTUPerEuro: { numerator: 1_000_000n, denominator: 1n } },
  });
  const signed = await SDK.Transaction.sign(prepared.signable, SDK.buildBasicAccountSigner(randomBytes(32).toString("hex")));
  const payload = { x402Version: 2, payload: { signedTransaction: SDK.Transaction.toJSON(signed) } };
  const expected = expectedSellerPayment(payload, { network: TESTNET, recipient: prepared.review.recipient, sponsor: prepared.review.sponsor });
  const hash = Buffer.from(SDK.Transaction.getAccountTransactionHash(SDK.Transaction.finalize(signed))).toString("hex");
  assert.equal(expected.transactionHash, hash);
  assert.equal(expected.amountMicroCcd, "1000000");
  assert.equal(expectedSellerPayment(payload, { network: "ccd:mainnet", recipient: prepared.review.recipient, sponsor: prepared.review.sponsor }), null);
  assert.equal(expectedSellerPayment(payload, { network: TESTNET, recipient: prepared.review.sender, sponsor: prepared.review.sponsor }), null);
});

test("concurrent duplicate seller requests claim one settlement and never expose content while it is pending", async (context) => {
  const { path, store } = setup(context);
  const otherStore = createPaymentStateStore(path);
  let resolveSettlement;
  let settlementCalls = 0;
  const wait = new Promise((resolve) => { resolveSettlement = resolve; });
  const first = createSellerFulfillment({ store, verifySettlement: async () => evidence, recoverSettlement: async () => ({ status: "unresolved" }) });
  const second = createSellerFulfillment({ store: otherStore, verifySettlement: async () => evidence, recoverSettlement: async () => ({ status: "unresolved" }) });
  const input = { requestDigest: "c".repeat(64), metadata, identity, content: "paid content", settle: async () => { settlementCalls += 1; await wait; return { success: true }; } };
  const initialPromise = first(input);
  const duplicate = await second(input);
  assert.equal(duplicate.status, "recovery_required");
  assert.equal(duplicate.content, null);
  resolveSettlement();
  const initial = await initialPromise;
  assert.equal(initial.status, "ready_to_deliver");
  assert.equal(settlementCalls, 1);
  store.close();
  otherStore.close();
});

test("interruption after a possible facilitator submission quarantines the request and cannot retry or release content", async (context) => {
  const { store } = setup(context);
  let settlementCalls = 0;
  const fulfill = createSellerFulfillment({ store, verifySettlement: async () => { throw new Error("process interruption after settlement call"); }, recoverSettlement: async () => ({ status: "unresolved" }) });
  const input = { requestDigest: "d".repeat(64), metadata, identity, content: "paid content", settle: async () => { settlementCalls += 1; return { success: true }; } };
  const interrupted = await fulfill(input);
  assert.equal(interrupted.status, "recovery_required");
  assert.equal(interrupted.content, null);
  const retry = await fulfill(input);
  assert.equal(retry.status, "recovery_required");
  assert.equal(retry.content, null);
  assert.equal(settlementCalls, 1);
  store.close();
});

test("read-only recovery after a possible submission releases only after matching finality", async (context) => {
  const { store } = setup(context);
  let settleCalls = 0;
  const recover = async () => evidence;
  const first = createSellerFulfillment({
    store, recoverSettlement: recover,
    verifySettlement: async () => { throw new Error("simulated crash after facilitator response"); },
  });
  const input = {
    requestDigest: "e".repeat(64), metadata, identity, content: "paid bytes",
    settle: async () => { settleCalls += 1; return { success: true }; },
  };
  const uncertain = await first(input);
  assert.equal(uncertain.status, "recovery_required");
  assert.equal(uncertain.content, null);
  const restarted = createSellerFulfillment({ store, recoverSettlement: recover, verifySettlement: async () => assert.fail("recovery must not settle") });
  const result = await restarted({ ...input, settle: async () => { settleCalls += 1; throw new Error("must not resubmit"); } });
  assert.equal(result.status, "ready_to_deliver");
  assert.equal(result.recovered, true);
  assert.equal(result.content, "paid bytes");
  assert.equal(settleCalls, 1);
  store.close();
});

test("failed, pending and mismatched settlement evidence cannot create a delivery artifact", async (context) => {
  for (const [index, result] of [
    [{ success: false }, null],
    [{ success: true }, { status: "unresolved" }],
    [{ success: true }, { status: "mismatch" }],
  ].entries()) {
    await context.test(`case ${index}`, async (subtest) => {
      const { store } = setup(subtest);
      const fulfill = createSellerFulfillment({ store, verifySettlement: async () => result[1], recoverSettlement: async () => ({ status: "unresolved" }) });
      const response = await fulfill({
        requestDigest: String(index + 1).repeat(64), metadata, identity, content: "must not escape",
        settle: async () => result[0],
      });
      assert.equal(response.content, null);
      assert.notEqual(response.status, "ready_to_deliver");
      store.close();
    });
  }
});
