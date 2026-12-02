import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuditLog } from "../src/audit.mjs";
import { createPaymentRecovery, findBlockingPaymentIntent } from "../src/payment-recovery.mjs";

const ownerId = "user_test1234:sess_test5678";
const intent = {
  id: "dispatch-intent-01",
  status: "settlement-dispatch-intent",
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  transactionHash: "a".repeat(64),
  buyer: "buyer-address",
  seller: "seller-address",
  sponsor: "sponsor-address",
  amountMicroCcd: "1000000",
  asset: "CCD",
  buyerAuthorizationHash: createHash("sha256").update(ownerId).digest("hex"),
};

test("recovery reads only the persisted transaction and records finalized settlement as fulfilment unconfirmed", async () => {
  const records = [intent];
  let observed;
  let appended;
  const reconcile = createPaymentRecovery({
    getRecords: () => records,
    append: (event) => { appended = { ...event, id: "reconcile-01" }; records.push(appended); return appended; },
    readFinalized: async (expected) => { observed = expected; return { status: "verified" }; },
  });
  const result = await reconcile(intent.id, ownerId);
  assert.equal(result.status, "settlement_verified_fulfillment_unconfirmed");
  assert.equal(observed.transactionHash, intent.transactionHash);
  assert.equal(observed.network, intent.network);
  assert.equal(appended.parentId, intent.id);
  assert.equal(appended.status, "payment_finalized_fulfillment_unconfirmed");
  assert.match(appended.finality, /does not retry or release content/u);
  const duplicate = await reconcile(intent.id, ownerId);
  assert.deepEqual(duplicate, result);
  assert.equal(records.length, 2, "repeat reconciliation must not create another outcome or fulfilment");
});

test("recovery rejects another browser session and never trusts caller-supplied chain fields", async () => {
  let reads = 0;
  const reconcile = createPaymentRecovery({
    getRecords: () => [intent], append: () => assert.fail("must not append"),
    readFinalized: async () => { reads += 1; return { status: "verified" }; },
  });
  assert.deepEqual(await reconcile(intent.id, "user_other1234:sess_other5678"), { status: "blocked", reason: "payment_intent_not_recoverable" });
  assert.equal(reads, 0);
});

test("pending, failed and mismatched reads stay unresolved and do not create a receipt", async (context) => {
  for (const [status, expected] of [
    [{ status: "unresolved", reason: "transaction_not_finalized" }, "settlement_unresolved"],
    [{ status: "mismatch", reason: "finalized_transaction_does_not_match_review" }, "settlement_mismatch"],
  ]) {
    await context.test(expected, async () => {
      let appends = 0;
      const reconcile = createPaymentRecovery({
        getRecords: () => [intent], append: () => { appends += 1; },
        readFinalized: async () => status,
      });
      const result = await reconcile(intent.id, ownerId);
      assert.equal(result.status, expected);
      assert.equal(appends, 0);
    });
  }
});

test("recovery refuses malformed or non-Testnet dispatch intents", async () => {
  let reads = 0;
  const reconcile = createPaymentRecovery({
    getRecords: () => [{ ...intent, network: "ccd:mainnet" }], append: () => {},
    readFinalized: async () => { reads += 1; },
  });
  assert.equal((await reconcile(intent.id, ownerId)).status, "blocked");
  assert.equal(reads, 0);
});

test("durable unresolved and fulfillment-pending intents block new payments across restart", () => {
  assert.equal(findBlockingPaymentIntent([intent], intent.buyerAuthorizationHash).id, intent.id);
  assert.equal(findBlockingPaymentIntent([intent, { parentId: intent.id, status: "settlement_unresolved" }], intent.buyerAuthorizationHash).id, intent.id);
  assert.equal(findBlockingPaymentIntent([intent, { parentId: intent.id, status: "payment_finalized_fulfillment_unconfirmed" }], intent.buyerAuthorizationHash).id, intent.id);
  assert.equal(findBlockingPaymentIntent([intent, { parentId: intent.id, status: "paid_and_finalized" }], intent.buyerAuthorizationHash), null);
  assert.equal(findBlockingPaymentIntent([intent], "another-owner-hash"), null);
});

test("payment replay barrier survives reopening the local audit journal", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "countercheck-payment-recovery-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "journal.jsonl");
  const firstProcessLog = createAuditLog(path);
  const persistedIntent = firstProcessLog.append({ status: intent.status, network: intent.network, transactionHash: intent.transactionHash,
    buyer: intent.buyer, seller: intent.seller, sponsor: intent.sponsor, amountMicroCcd: intent.amountMicroCcd,
    asset: intent.asset, buyerAuthorizationHash: intent.buyerAuthorizationHash }, { durable: true });
  firstProcessLog.append({ status: "settlement_unresolved", parentId: persistedIntent.id, transactionHash: intent.transactionHash }, { durable: true });
  const restartedProcessLog = createAuditLog(path);
  assert.equal(findBlockingPaymentIntent(restartedProcessLog.all(), intent.buyerAuthorizationHash).id, persistedIntent.id);
});
