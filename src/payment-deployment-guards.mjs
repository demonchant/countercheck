import path from "node:path";
import { timingSafeEqual } from "node:crypto";

function absolutePath(value) {
  return typeof value === "string" && (path.posix.isAbsolute(value)
    || (process.platform === "win32" && path.win32.isAbsolute(value)));
}

/** Compare deployment-provided values without exposing either token or a token digest. */
export function recoveryTokensMatch(buyerToken, sellerToken) {
  if (typeof buyerToken !== "string" || typeof sellerToken !== "string"
    || buyerToken.length < 32 || sellerToken.length < 32) return false;
  const buyer = Buffer.from(buyerToken, "utf8");
  const seller = Buffer.from(sellerToken, "utf8");
  return buyer.length === seller.length && timingSafeEqual(buyer, seller);
}

export function assertBuyerPaymentDeployment({ paymentsEnabled, paymentStatePath, sellerRecoveryToken }) {
  if (!paymentsEnabled) return;
  if (!absolutePath(paymentStatePath)) {
    throw new Error("PAYMENTS_ENABLED requires an explicit absolute PAYMENT_STATE_PATH on persistent storage.");
  }
  if (typeof sellerRecoveryToken !== "string" || sellerRecoveryToken.length < 32) {
    throw new Error("PAYMENTS_ENABLED requires SELLER_RECOVERY_TOKEN with at least 32 characters.");
  }
}

export function assertSellerSettlementDeployment({ settlementEnabled, challengeOnly, render, paymentStatePath, recoveryToken }) {
  if (!settlementEnabled) return;
  if (challengeOnly) throw new Error("Challenge-only mode refuses facilitator settlement to be enabled.");
  if (typeof recoveryToken !== "string" || recoveryToken.length < 32) {
    throw new Error("Seller settlement requires a separate SELLER_RECOVERY_TOKEN of at least 32 characters.");
  }
  if (!absolutePath(paymentStatePath)) {
    throw new Error("Seller settlement requires an explicit absolute PAYMENT_STATE_PATH on persistent storage.");
  }
  if (render) {
    throw new Error("Render seller settlement is disabled until a persistent seller volume and ambiguous-settlement recovery path are deployed and verified.");
  }
}
