import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertBuyerPaymentDeployment, assertSellerSettlementDeployment, recoveryTokensMatch } from "../src/payment-deployment-guards.mjs";

const persistentPath = "/var/data/payment-state.sqlite";
const secret = randomBytes(32).toString("hex");

test("disabled buyer payments remain startable without payment storage or recovery secret", () => {
  assert.doesNotThrow(() => assertBuyerPaymentDeployment({ paymentsEnabled: false, paymentStatePath: "", sellerRecoveryToken: "" }));
});

test("enabled buyer payments fail startup without explicit persistent path or recovery secret", () => {
  assert.throws(() => assertBuyerPaymentDeployment({ paymentsEnabled: true, paymentStatePath: "", sellerRecoveryToken: secret }), /PAYMENT_STATE_PATH/u);
  assert.throws(() => assertBuyerPaymentDeployment({ paymentsEnabled: true, paymentStatePath: "./data/state.sqlite", sellerRecoveryToken: secret }), /PAYMENT_STATE_PATH/u);
  assert.throws(() => assertBuyerPaymentDeployment({ paymentsEnabled: true, paymentStatePath: persistentPath, sellerRecoveryToken: "short" }), /SELLER_RECOVERY_TOKEN/u);
  assert.doesNotThrow(() => assertBuyerPaymentDeployment({ paymentsEnabled: true, paymentStatePath: persistentPath, sellerRecoveryToken: secret }));
});

test("disabled seller settlement remains startable without persistent path or recovery secret", () => {
  assert.doesNotThrow(() => assertSellerSettlementDeployment({ settlementEnabled: false, challengeOnly: true, render: true, paymentStatePath: "", recoveryToken: "" }));
});

test("seller settlement requires non-challenge mode, explicit durable path and recovery token", () => {
  const base = { settlementEnabled: true, challengeOnly: false, render: false, paymentStatePath: persistentPath, recoveryToken: secret };
  assert.throws(() => assertSellerSettlementDeployment({ ...base, challengeOnly: true }), /Challenge-only/u);
  assert.throws(() => assertSellerSettlementDeployment({ ...base, paymentStatePath: "" }), /PAYMENT_STATE_PATH/u);
  assert.throws(() => assertSellerSettlementDeployment({ ...base, paymentStatePath: "./data/state.sqlite" }), /PAYMENT_STATE_PATH/u);
  assert.throws(() => assertSellerSettlementDeployment({ ...base, recoveryToken: "short" }), /SELLER_RECOVERY_TOKEN/u);
  assert.doesNotThrow(() => assertSellerSettlementDeployment(base));
});

test("Render seller settlement stays hard-blocked even when future prerequisites are present", () => {
  assert.throws(() => assertSellerSettlementDeployment({
    settlementEnabled: true, challengeOnly: false, render: true, paymentStatePath: "/var/data/seller.sqlite", recoveryToken: secret,
  }), /Render seller settlement is disabled/u);
});

test("recovery-token compatibility returns only a boolean and rejects missing, short or mismatched values", () => {
  const buyer = "same-test-only-secret-value-0123456789";
  const seller = "same-test-only-secret-value-0123456789";
  assert.equal(recoveryTokensMatch(buyer, seller), true);
  assert.equal(recoveryTokensMatch(buyer, "different-test-only-secret-value-012345"), false);
  assert.equal(recoveryTokensMatch("short", "short"), false);
  assert.equal(recoveryTokensMatch(undefined, seller), false);
});

test("token configuration checker reports match/mismatch without printing fixture values", () => {
  const script = fileURLToPath(new URL("../scripts/verify-recovery-token-config.mjs", import.meta.url));
  const buyer = "fixture-buyer-token-value-never-log-123456";
  const cleanEnv = Object.fromEntries(["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  const matching = spawnSync(process.execPath, [script], {
    encoding: "utf8", env: { ...cleanEnv, COUNTERCHECK_BUYER_RECOVERY_TOKEN: buyer, COUNTERCHECK_SELLER_RECOVERY_TOKEN: buyer },
  });
  assert.equal(matching.status, 0);
  assert.equal(matching.stdout, "MATCH\n");
  assert.equal(matching.stdout.includes(buyer), false);
  const mismatching = spawnSync(process.execPath, [script], {
    encoding: "utf8", env: { ...cleanEnv, COUNTERCHECK_BUYER_RECOVERY_TOKEN: buyer, COUNTERCHECK_SELLER_RECOVERY_TOKEN: `${buyer}x` },
  });
  assert.equal(mismatching.status, 1);
  assert.equal(mismatching.stdout, "MISSING_OR_MISMATCH\n");
  assert.equal(mismatching.stdout.includes(buyer), false);
});
