import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaymentStateStore } from "../src/payment-state-store.mjs";
import { createSellerFulfillment } from "../src/seller-fulfillment.mjs";
import { createSellerRecoveryRoute, verifyStoredSellerSettlement } from "../src/seller-recovery-route.mjs";

const token = randomBytes(32).toString("hex");
const requestDigest = "b".repeat(64);
const expected = {
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  transactionHash: "a".repeat(64),
  sender: "testnet-buyer", recipient: "testnet-seller", sponsor: "testnet-sponsor",
  amountMicroCcd: "1000000", asset: "CCD",
};
const identity = { buyerBadge: "buyer-badge", sellerBadge: "seller-badge", sellerWallet: expected.recipient };
const verifiedIdentity = { buyer: { status: "verified" }, seller: { status: "verified" } };
const content = '{"resource":"paid-test-resource"}';
const finalized = { status: "verified", ...expected, blockHash: "c".repeat(64) };

function makeFixture(context, { evidence = finalized, identityResult = verifiedIdentity, signedReceipt = null } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "countercheck-seller-http-"));
  const path = join(directory, "seller.sqlite");
  const store = createPaymentStateStore(path);
  store.claimSellerFulfillment(requestDigest, expected);
  let finalityReads = 0;
  let settlementCalls = 0;
  const recoverSettlement = (metadata) => verifyStoredSellerSettlement(metadata, {
    network: expected.network, recipient: expected.recipient, sponsor: expected.sponsor,
    amountMicroCcd: expected.amountMicroCcd,
  }, async () => { finalityReads += 1; return typeof evidence === "function" ? evidence(metadata) : evidence; });
  const fulfill = createSellerFulfillment({ store, verifySettlement: async () => assert.fail("recovery must not perform a settlement"), recoverSettlement });
  const route = createSellerRecoveryRoute({
    store, fulfill, recoveryToken: token,
    verifyIdentity: async (sender) => sender === expected.sender ? identityResult : { buyer: { status: "blocked" }, seller: { status: "blocked" } },
    content, identity, getSignedReceipt: () => signedReceipt,
  });
  const server = createServer(async (request, response) => {
    if (!await route(request, response, new URL(request.url, "http://localhost").pathname)) {
      response.writeHead(404).end();
    }
  });
  context.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    try { store.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  });
  return new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => {
    if (error) reject(error);
    else resolve({
      path, store, server, url: `http://127.0.0.1:${server.address().port}/fulfillment/recover`,
      get finalityReads() { return finalityReads; }, get settlementCalls() { return settlementCalls; },
    });
  }));
}

async function recover(url, { authorization = `Bearer ${token}`, digest = requestDigest } = {}) {
  const headers = { "content-type": "application/json" };
  if (authorization !== null) headers.authorization = authorization;
  return fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({ requestDigest: digest }),
  });
}

test("HTTP recovery rejects missing, incorrect and non-Bearer authorization without reading identity or chain", async (context) => {
  const fixture = await makeFixture(context);
  for (const authorization of [null, "wrong-token-value-that-is-long-enough-012345", token]) {
    const response = await recover(fixture.url, { authorization });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  }
  assert.equal(fixture.finalityReads, 0);
});

test("authenticated HTTP recovery delivers only a finalized matching artifact and duplicate requests replay the same receipt", async (context) => {
  const fixture = await makeFixture(context);
  const first = await recover(fixture.url);
  assert.equal(first.status, 200);
  assert.equal(await first.text(), content);
  assert.equal(first.headers.get("x-countercheck-fulfillment-replay"), "true");
  const firstReceipt = JSON.parse(Buffer.from(first.headers.get("x-countercheck-delivery-receipt"), "base64url").toString("utf8"));
  assert.equal(firstReceipt.transactionHash, expected.transactionHash);
  assert.equal(firstReceipt.blockHash, finalized.blockHash);

  const duplicate = await recover(fixture.url);
  assert.equal(duplicate.status, 200);
  assert.equal(await duplicate.text(), content);
  const duplicateReceipt = JSON.parse(Buffer.from(duplicate.headers.get("x-countercheck-delivery-receipt"), "base64url").toString("utf8"));
  assert.deepEqual(duplicateReceipt, firstReceipt);
  assert.equal(fixture.finalityReads, 1);
  assert.equal(fixture.settlementCalls, 0);
});

test("recovery returns the seller signature envelope only after the persisted receipt is signed", async (context) => {
  const signature = { 0: { 0: "a".repeat(128) } };
  const fixture = await makeFixture(context, { signedReceipt: { signerAccount: expected.recipient, signature } });
  const response = await recover(fixture.url);
  assert.equal(response.status, 200);
  const envelope = JSON.parse(Buffer.from(response.headers.get("x-countercheck-delivery-receipt"), "base64url").toString("utf8"));
  assert.equal(envelope.version, 1);
  assert.equal(envelope.signerAccount, expected.recipient);
  assert.equal(envelope.receipt.transactionHash, expected.transactionHash);
  assert.deepEqual(envelope.signature, signature);
});

test("pending settlement returns no content and never settles or persists a delivery", async (context) => {
  const fixture = await makeFixture(context, { evidence: { status: "unresolved", reason: "transaction_not_finalized" } });
  const response = await recover(fixture.url);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "settlement_not_finalized_or_mismatched" });
  assert.equal(fixture.store.getSellerFulfillment(requestDigest).state, "settlement_unknown");
  assert.equal(fixture.settlementCalls, 0);
});

test("wrong finalized transaction hash is rejected without response content", async (context) => {
  const fixture = await makeFixture(context, { evidence: { ...finalized, transactionHash: "d".repeat(64) } });
  const response = await recover(fixture.url);
  assert.equal(response.status, 409);
  assert.equal(await response.text(), '{"error":"settlement_not_finalized_or_mismatched"}');
  assert.equal(fixture.store.getSellerFulfillment(requestDigest).state, "settlement_unknown");
});

for (const [field, value] of [["recipient", "other-recipient"], ["amountMicroCcd", "1000001"]]) {
  test(`HTTP recovery rejects corrupted stored ${field} before finality read or delivery`, async (context) => {
    const fixture = await makeFixture(context);
    fixture.store.close();
    const db = new DatabaseSync(fixture.path);
    const row = db.prepare("SELECT record_json FROM seller_fulfillments WHERE request_digest = ?").get(requestDigest);
    const record = JSON.parse(row.record_json);
    record.metadata[field] = value;
    db.prepare("UPDATE seller_fulfillments SET record_json = ? WHERE request_digest = ?").run(JSON.stringify(record), requestDigest);
    db.close();
    const restartedStore = createPaymentStateStore(fixture.path);
    let finalityReads = 0;
    const originalRoute = fixture.server.listeners("request")[0];
    const fulfill = createSellerFulfillment({
      store: restartedStore, verifySettlement: async () => assert.fail("recovery must not settle"),
      recoverSettlement: (metadata) => verifyStoredSellerSettlement(metadata, {
        network: expected.network, recipient: expected.recipient, sponsor: expected.sponsor,
        amountMicroCcd: expected.amountMicroCcd,
      }, async () => { finalityReads += 1; return finalized; }),
    });
    const route = createSellerRecoveryRoute({
      store: restartedStore, fulfill, recoveryToken: token,
      verifyIdentity: async () => verifiedIdentity, content, identity,
    });
    fixture.server.removeListener("request", originalRoute);
    fixture.server.on("request", async (request, response) => { await route(request, response, new URL(request.url, "http://localhost").pathname); });
    const response = await recover(fixture.url);
    assert.equal(response.status, 409);
    assert.equal(await response.text(), '{"error":"settlement_not_finalized_or_mismatched"}');
    assert.equal(finalityReads, 0);
    assert.equal(restartedStore.getSellerFulfillment(requestDigest).state, "settlement_unknown");
    restartedStore.close();
  });
}

test("HTTP recovery after app and SQLite reopen recovers finalized delivery exactly once", async (context) => {
  const fixture = await makeFixture(context);
  fixture.store.close();
  const restartedStore = createPaymentStateStore(fixture.path);
  const fulfill = createSellerFulfillment({
    store: restartedStore, verifySettlement: async () => assert.fail("restart recovery must not settle"),
    recoverSettlement: async (metadata) => verifyStoredSellerSettlement(metadata, {
      network: expected.network, recipient: expected.recipient, sponsor: expected.sponsor,
      amountMicroCcd: expected.amountMicroCcd,
    }, async () => finalized),
  });
  const route = createSellerRecoveryRoute({ store: restartedStore, fulfill, recoveryToken: token,
    verifyIdentity: async () => verifiedIdentity, content, identity });
  fixture.server.removeAllListeners("request");
  fixture.server.on("request", async (request, response) => { await route(request, response, new URL(request.url, "http://localhost").pathname); });
  const response = await recover(fixture.url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), content);
  assert.equal(restartedStore.getSellerFulfillment(requestDigest).state, "settlement_verified_ready");
  restartedStore.close();
});

test("unverified Registry identity fails closed before finality or content release", async (context) => {
  const fixture = await makeFixture(context, { identityResult: { buyer: { status: "blocked" }, seller: { status: "verified" } } });
  const response = await recover(fixture.url);
  assert.equal(response.status, 403);
  assert.equal(await response.text(), '{"error":"registry_identity_unverified"}');
  assert.equal(fixture.finalityReads, 0);
  assert.equal(fixture.store.getSellerFulfillment(requestDigest).state, "settlement_unknown");
});
