import { recoveryTokensMatch } from "../src/payment-deployment-guards.mjs";

const matched = recoveryTokensMatch(
  process.env.COUNTERCHECK_BUYER_RECOVERY_TOKEN,
  process.env.COUNTERCHECK_SELLER_RECOVERY_TOKEN,
);
if (matched) {
  process.stdout.write("MATCH\n");
} else {
  process.stdout.write("MISSING_OR_MISMATCH\n");
  process.exitCode = 1;
}
