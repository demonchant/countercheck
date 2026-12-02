import test from "node:test";
import assert from "node:assert/strict";

async function rejectsMainnetImport(moduleUrl, expectedError) {
  const previous = process.env.CONCORDIUM_NETWORK;
  process.env.CONCORDIUM_NETWORK = "ccd:mainnet";
  try {
    await assert.rejects(import(`${moduleUrl}?mainnet-config-guard=${Date.now()}-${Math.random()}`), expectedError);
  } finally {
    if (previous === undefined) delete process.env.CONCORDIUM_NETWORK;
    else process.env.CONCORDIUM_NETWORK = previous;
  }
}

test("buyer configuration refuses a Mainnet network value at module startup", async () => {
  await rejectsMainnetImport("../src/config.mjs", /testnet-only/u);
});

test("facilitator configuration refuses a Mainnet network value at module startup", async () => {
  await rejectsMainnetImport("../src/facilitator-config.mjs", /Testnet-only/u);
});
