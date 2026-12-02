import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import "../src/node-crypto-shims.mjs";
import * as SDK from "@concordium/web-sdk";
import { getPublicKey } from "@concordium/web-sdk/shims/ed25519";
import { COUNTERCHECK_PAID_RESOURCE } from "../src/fulfillment-contract.mjs";
import { digestJson } from "../src/seller-fulfillment.mjs";
import { deliveryReceiptSigningMessage, verifySellerSignedDeliveryReceipt } from "../src/seller-receipt-signature.mjs";

const sellerWallet = SDK.AccountAddress.fromBuffer(new Uint8Array(32).fill(2)).toString();
const otherWallet = SDK.AccountAddress.fromBuffer(new Uint8Array(32).fill(3)).toString();
const sellerBadge = "registry-verified-seller";
const content = JSON.stringify(COUNTERCHECK_PAID_RESOURCE);
const privateKey = randomBytes(32).toString("hex");

async function signedFixture() {
  const address = SDK.AccountAddress.fromBase58(sellerWallet);
  const verifyKey = Buffer.from(await getPublicKey(Buffer.from(privateKey, "hex"))).toString("hex");
  const accountInfo = {
    accountAddress: address,
    accountThreshold: 1,
    accountCredentials: {
      0: {
        version: 0,
        value: {
          type: "initial",
          contents: {
            regId: "a".repeat(64),
            credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey } } },
          },
        },
      },
    },
  };
  const expected = {
    network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    transactionHash: "a".repeat(64), sender: "buyer-account", recipient: sellerWallet,
    sponsor: "sponsor-account", amountMicroCcd: "1000000", asset: "CCD",
    requestDigest: "b".repeat(64), buyerBadge: "registry-verified-buyer", sellerBadge, sellerWallet,
    blockHash: "c".repeat(64),
  };
  const receipt = {
    version: 1, network: expected.network, transactionHash: expected.transactionHash,
    sender: expected.sender, buyer: expected.sender, recipient: expected.recipient, sponsor: expected.sponsor,
    amountMicroCcd: expected.amountMicroCcd, asset: expected.asset, blockHash: expected.blockHash,
    requestDigest: expected.requestDigest, buyerBadge: expected.buyerBadge, sellerBadge,
    sellerWallet, contentSha256: await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content)).then((bytes) =>
      [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("")),
    issuedAt: "2026-12-01T00:00:00.000Z",
  };
  receipt.receiptDigest = digestJson(receipt);
  const message = deliveryReceiptSigningMessage(receipt);
  const signature = await SDK.signMessage(address, message, SDK.buildBasicAccountSigner(privateKey));
  const sellerIdentityVerification = {
    status: "verified", active: true,
    binding: { network: "testnet", badge: sellerBadge, agentWallet: sellerWallet },
  };
  return { content, expected, accountInfo, sellerIdentityVerification, envelope: { version: 1, signerAccount: sellerWallet, receipt, signature } };
}

test("Concordium account signature verifies the complete payment and artifact receipt", async () => {
  const fixture = await signedFixture();
  assert.equal(await verifySellerSignedDeliveryReceipt(fixture), true);
});

test("seller receipt verification rejects wrong signers, modified content, altered receipt and replay", async () => {
  const fixture = await signedFixture();
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, envelope: { ...fixture.envelope, signerAccount: otherWallet } }), false);
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, content: `${fixture.content} ` }), false);
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, envelope: { ...fixture.envelope, receipt: { ...fixture.envelope.receipt, recipient: "buyer-account" } } }), false);
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, envelope: { ...fixture.envelope, signature: { 0: { 0: "00".repeat(64) } } } }), false);

  const replayedReceipt = { ...fixture.envelope.receipt, transactionHash: "d".repeat(64), requestDigest: "e".repeat(64) };
  const { receiptDigest, ...unsigned } = replayedReceipt;
  replayedReceipt.receiptDigest = digestJson(unsigned);
  assert.equal(await verifySellerSignedDeliveryReceipt({
    ...fixture,
    expected: { ...fixture.expected, transactionHash: replayedReceipt.transactionHash, requestDigest: replayedReceipt.requestDigest },
    envelope: { ...fixture.envelope, receipt: replayedReceipt },
  }), false);
});

test("seller verification rejects mismatched or missing chain account credentials", async () => {
  const fixture = await signedFixture();
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, accountInfo: { ...fixture.accountInfo, accountAddress: SDK.AccountAddress.fromBase58(otherWallet) } }), false);
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, accountInfo: null }), false);
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, sellerIdentityVerification: { ...fixture.sellerIdentityVerification, binding: { ...fixture.sellerIdentityVerification.binding, agentWallet: otherWallet } } }), false);
  assert.equal(await verifySellerSignedDeliveryReceipt({ ...fixture, envelope: fixture.envelope.receipt }), false);
});
