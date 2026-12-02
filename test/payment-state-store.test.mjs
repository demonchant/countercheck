import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaymentStateStore } from "../src/payment-state-store.mjs";

const directory = () => mkdtempSync(join(tmpdir(), "countercheck-payment-db-"));
const payment = (id = "intent-1") => ({
  id, ownerId: "browser-session-a", transactionHash: "a".repeat(64), signingDigest: "review-digest",
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", buyer: "buyer", seller: "seller", sponsor: "sponsor",
  amountMicroCcd: "1000000", asset: "CCD", feeMicroCcd: "10",
});

test("buyer dispatch idempotency and recovery state survive database reopen without persisting owner tokens", (context) => {
  const dir = directory();
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  const first = createPaymentStateStore(path);
  const claim = first.claimBuyerIntent(payment());
  assert.equal(claim.claimed, true);
  assert.equal(first.findBlockingBuyerIntent().state, "dispatch_unknown");
  first.close();

  const restarted = createPaymentStateStore(path);
  assert.equal(restarted.getBuyerIntent("intent-1", "browser-session-a").transactionHash, "a".repeat(64));
  assert.equal(restarted.getBuyerIntent("intent-1", "other-session"), null);
  assert.equal(restarted.findBlockingBuyerIntent().state, "dispatch_unknown");
  assert.equal(restarted.claimBuyerIntent(payment("intent-2")).claimed, false);
  const pending = restarted.updateBuyerIntent("intent-1", "settlement_verified_fulfillment_pending", { blockHash: "block" });
  assert.equal(pending.blockHash, "block");
  assert.equal(restarted.findBlockingBuyerIntent().id, "intent-1");
  assert.equal(JSON.stringify(restarted.listBuyerIntents()).includes("browser-session-a"), false);
  assert.throws(() => restarted.updateBuyerIntent("intent-1", "dispatch_unknown"), /Invalid payment state transition/u);
  assert.throws(() => restarted.updateBuyerIntent("intent-1", "settlement_verified_fulfillment_pending", { seller: "attacker" }), /Only settlement evidence/u);
  restarted.close();
});

test("independent database handles admit one unresolved buyer intent and one seller fulfilment claim", (context) => {
  const dir = directory();
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  const first = createPaymentStateStore(path);
  const second = createPaymentStateStore(path);
  const buyerClaims = [first, second].map((store, index) => Promise.resolve().then(() => store.claimBuyerIntent(payment(`buyer-${index}`))));
  const sellerMetadata = { network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", transactionHash: "f".repeat(64), sender: "buyer", recipient: "seller", sponsor: "sponsor", amountMicroCcd: "1000000", asset: "CCD" };
  const sellerClaims = [first, second].map((store) => Promise.resolve().then(() => store.claimSellerFulfillment("b".repeat(64), sellerMetadata)));
  return Promise.all([Promise.all(buyerClaims), Promise.all(sellerClaims)]).then(([buyers, sellers]) => {
    assert.equal(buyers.filter((claim) => claim.claimed).length, 1);
    assert.equal(sellers.filter((claim) => claim.claimed).length, 1);
    assert.equal(first.getSellerFulfillment("b".repeat(64)).state, "settlement_unknown");
    first.close();
    second.close();
  });
});

test("seller delivery artifacts are replayable and immutable only after a finalized-settlement gate", (context) => {
  const dir = directory();
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createPaymentStateStore(join(dir, "state.sqlite"));
  const digest = "c".repeat(64);
  const sellerMetadata = { network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", transactionHash: "f".repeat(64), sender: "buyer", recipient: "seller", sponsor: "sponsor", amountMicroCcd: "1000000", asset: "CCD", quoteDigest: "d".repeat(64) };
  const claim = store.claimSellerFulfillment(digest, sellerMetadata);
  assert.equal(claim.claimed, true);
  assert.equal(store.getSellerFulfillment(digest).state, "settlement_unknown");
  const duplicate = store.claimSellerFulfillment(digest, sellerMetadata);
  assert.equal(duplicate.claimed, false);
  assert.equal(duplicate.record.id, claim.record.id);
  assert.throws(() => store.updateSellerFulfillment(digest, "settlement_verified_ready", { content: "paid bytes" }), /verified final Testnet evidence/u);
  store.close();
});
