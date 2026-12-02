import { createServer } from "node:http";
import { createPaymentStateStore } from "../../src/payment-state-store.mjs";
import { createSellerFulfillment } from "../../src/seller-fulfillment.mjs";
import { createSellerRecoveryRoute, verifyStoredSellerSettlement } from "../../src/seller-recovery-route.mjs";

const [databasePath] = process.argv.slice(2);
const token = process.env.TEST_FIXTURE_RECOVERY_TOKEN || "";
const requestDigest = "b".repeat(64);
const terms = {
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", transactionHash: "a".repeat(64),
  sender: "fixture-buyer", recipient: "fixture-seller", sponsor: "fixture-sponsor",
  amountMicroCcd: "1000000", asset: "CCD",
};
const proof = { status: "verified", ...terms, blockHash: "c".repeat(64) };
const identity = { buyerBadge: "fixture-buyer-badge", sellerBadge: "fixture-seller-badge", sellerWallet: terms.recipient };
const store = createPaymentStateStore(databasePath);
const fulfill = createSellerFulfillment({
  store,
  verifySettlement: async () => { throw new Error("This non-payment fixture cannot settle."); },
  recoverSettlement: (metadata) => verifyStoredSellerSettlement(metadata, {
    network: terms.network, recipient: terms.recipient, sponsor: terms.sponsor,
    amountMicroCcd: terms.amountMicroCcd,
  }, async () => proof),
});
const recovery = createSellerRecoveryRoute({
  store,
  fulfill,
  recoveryToken: token,
  verifyIdentity: async () => ({ buyer: { status: "verified" }, seller: { status: "verified" } }),
  content: '{"fixture":"non-payment-recovery"}',
  identity,
});

const server = createServer(async (request, response) => {
  const handled = await recovery(request, response, new URL(request.url || "/", "http://127.0.0.1").pathname);
  if (!handled) response.writeHead(404).end();
  if (handled) response.once("finish", () => server.close(() => store.close()));
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`PORT=${server.address().port}\n`));
setTimeout(() => {
  process.stderr.write("fixture_process_timeout\n");
  process.exitCode = 2;
  server.close(() => store.close());
}, 15_000).unref();
