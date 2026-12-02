import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../src/node-crypto-shims.mjs";
import * as SDK from "@concordium/web-sdk";
import { getPublicKey } from "@concordium/web-sdk/shims/ed25519";
import { createPaymentStateStore } from "../src/payment-state-store.mjs";
import { createSellerReceiptSignatureRoute } from "../src/seller-receipt-signature-route.mjs";
import { digestJson } from "../src/seller-fulfillment.mjs";
import { deliveryReceiptSigningMessage } from "../src/seller-receipt-signature.mjs";

const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const testAccount = (byte) => SDK.AccountAddress.fromBuffer(new Uint8Array(32).fill(byte)).toString();
const sellerWallet = testAccount(2);
const buyerWallet = testAccount(1);
const sponsor = testAccount(3);
const sellerBadge = "seller-test-badge";
const buyerBadge = "buyer-test-badge";
const requestDigest = "b".repeat(64);
const privateKey = randomBytes(32).toString("hex");
const content = JSON.stringify({ paid: true, network: TESTNET, artifact: "countercheck-test-artifact-v1" });

async function setup(context, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "countercheck-seller-signature-"));
  const store = createPaymentStateStore(join(directory, "seller-signatures.sqlite"));
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const metadata = {
    network: TESTNET, transactionHash: "a".repeat(64), sender: buyerWallet, recipient: sellerWallet,
    sponsor, amountMicroCcd: "1000000", asset: "CCD",
  };
  const evidence = { status: "verified", ...metadata, blockHash: "c".repeat(64) };
  store.claimSellerFulfillment(requestDigest, metadata);
  const receipt = {
    version: 1, network: TESTNET, transactionHash: metadata.transactionHash,
    sender: buyerWallet, buyer: buyerWallet, recipient: sellerWallet, sponsor,
    amountMicroCcd: "1000000", asset: "CCD", blockHash: evidence.blockHash,
    requestDigest, buyerBadge, sellerBadge, sellerWallet,
    contentSha256: createHash("sha256").update(content).digest("hex"),
    issuedAt: "2026-12-01T00:00:00.000Z",
  };
  receipt.receiptDigest = digestJson(receipt);
  store.updateSellerFulfillment(requestDigest, "settlement_verified_ready", { content, receipt, chainVerification: evidence });
  const verifyKey = Buffer.from(await getPublicKey(Buffer.from(privateKey, "hex"))).toString("hex");
  const accountInfo = {
    accountAddress: SDK.AccountAddress.fromBase58(sellerWallet), accountThreshold: 1,
    accountCredentials: { 0: { version: 0, value: { type: "initial", contents: {
      regId: "d".repeat(64), credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey } } },
    } } } },
  };
  const identity = {
    buyer: { status: "verified" },
    seller: { status: "verified", active: true, binding: { network: "testnet", badge: sellerBadge, agentWallet: sellerWallet } },
  };
  const route = createSellerReceiptSignatureRoute({
    store,
    verifyIdentity: async () => overrides.identity || identity,
    getAccountInfo: async () => accountInfo,
    readFinalized: async () => overrides.finality || evidence,
  });
  const server = createServer((request, response) => { void route(request, response, new URL(request.url, "http://localhost").pathname).then((handled) => { if (!handled) { response.writeHead(404); response.end(); } }); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { store, path: join(directory, "seller-signatures.sqlite"), route, baseUrl, receipt, evidence, accountInfo };
}

test("seller signing endpoint exposes only finalized receipt details and stores a wallet-verified signature", async (context) => {
  const fixture = await setup(context);
  const pendingResponse = await fetch(`${fixture.baseUrl}/fulfillment/signatures/pending`);
  const pending = await pendingResponse.json();
  assert.equal(pendingResponse.status, 200);
  assert.equal(pending.pending.length, 1);
  assert.equal(pending.pending[0].requestDigest, requestDigest);
  assert.equal(JSON.stringify(pending).includes(content), false);

  const detailResponse = await fetch(`${fixture.baseUrl}/fulfillment/signatures/${requestDigest}`);
  const detail = await detailResponse.json();
  assert.equal(detailResponse.status, 200);
  assert.equal(detail.message, deliveryReceiptSigningMessage(fixture.receipt));
  const signature = await SDK.signMessage(fixture.accountInfo.accountAddress, detail.message, SDK.buildBasicAccountSigner(privateKey));
  const signedResponse = await fetch(`${fixture.baseUrl}/fulfillment/signatures/${requestDigest}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }),
  });
  const signed = await signedResponse.json();
  assert.equal(signedResponse.status, 200);
  assert.equal(signed.status, "signed");
  const duplicateResponse = await fetch(`${fixture.baseUrl}/fulfillment/signatures/${requestDigest}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }),
  });
  assert.equal(duplicateResponse.status, 200);
  assert.equal((await duplicateResponse.json()).status, "already_signed");
  assert.equal(fixture.store.listSellerReceiptsAwaitingSignature().length, 0);
  assert.equal(fixture.store.getSellerReceiptSignature(requestDigest).signerAccount, sellerWallet);
  const reopenedStore = createPaymentStateStore(fixture.path);
  assert.equal(reopenedStore.getSellerReceiptSignature(requestDigest).signature[0][0], signature[0][0]);
  reopenedStore.close();
});

test("seller signing endpoint rejects wrong signer identity and unresolved finality", async (context) => {
  const identityFixture = await setup(context, { identity: { buyer: { status: "verified" }, seller: { status: "unverified" } } });
  const detail = await (await fetch(`${identityFixture.baseUrl}/fulfillment/signatures/${requestDigest}`)).json();
  const signature = await SDK.signMessage(identityFixture.accountInfo.accountAddress, detail.message, SDK.buildBasicAccountSigner(privateKey));
  const denied = await fetch(`${identityFixture.baseUrl}/fulfillment/signatures/${requestDigest}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }),
  });
  assert.equal(denied.status, 403);
  assert.equal(identityFixture.store.getSellerReceiptSignature(requestDigest), null);

  const finalityFixture = await setup(context, { finality: { status: "unresolved" } });
  const finalityDetail = await (await fetch(`${finalityFixture.baseUrl}/fulfillment/signatures/${requestDigest}`)).json();
  const finalitySignature = await SDK.signMessage(finalityFixture.accountInfo.accountAddress, finalityDetail.message, SDK.buildBasicAccountSigner(privateKey));
  const blocked = await fetch(`${finalityFixture.baseUrl}/fulfillment/signatures/${requestDigest}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: finalitySignature }),
  });
  assert.equal(blocked.status, 409);
  assert.equal(finalityFixture.store.getSellerReceiptSignature(requestDigest), null);
});
