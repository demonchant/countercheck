import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPaymentStateStore } from "../src/payment-state-store.mjs";

const requestDigest = "b".repeat(64);
const fixtureToken = "not-a-production-token-test-fixture-123456789";
const childScript = fileURLToPath(new URL("./fixtures/seller-recovery-process.mjs", import.meta.url));
const metadata = {
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27", transactionHash: "a".repeat(64),
  sender: "fixture-buyer", recipient: "fixture-seller", sponsor: "fixture-sponsor",
  amountMicroCcd: "1000000", asset: "CCD",
};

function spawnRecoveryProcess(databasePath) {
  const env = Object.fromEntries(["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  env.TEST_FIXTURE_RECOVERY_TOKEN = fixtureToken;
  const child = spawn(process.execPath, [childScript, databasePath], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("recovery fixture process did not start")), 8_000);
    child.on("error", (error) => { clearTimeout(timeout); reject(error); });
    const checkPort = () => {
      const match = stdout.match(/(?:^|\n)PORT=(\d+)/u);
      if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
    };
    child.stdout.on("data", checkPort);
    child.on("exit", (code) => {
      if (!stdout.includes("PORT=")) { clearTimeout(timeout); reject(new Error(`fixture process exited (${code}): ${stderr}`)); }
    });
  });
  const exited = new Promise((resolve, reject) => child.once("exit", (code) => {
    if (code === 0) resolve();
    else reject(new Error(`fixture process exited (${code}): ${stderr}`));
  }));
  return { child, ready, exited };
}

test("non-payment fixture recovers the same SQLite delivery after an actual app-process restart", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "countercheck-process-recovery-"));
  const databasePath = join(directory, "seller.sqlite");
  const store = createPaymentStateStore(databasePath);
  const claim = store.claimSellerFulfillment(requestDigest, metadata);
  assert.equal(claim.claimed, true);
  store.close();
  context.after(() => rmSync(directory, { recursive: true, force: true }));

  async function requestFromFreshProcess() {
    const process = spawnRecoveryProcess(databasePath);
    let response;
    try {
      const port = await process.ready;
      response = await fetch(`http://127.0.0.1:${port}/fulfillment/recover`, {
        method: "POST",
        headers: { authorization: `Bearer ${fixtureToken}`, "content-type": "application/json" },
        body: JSON.stringify({ requestDigest }),
      });
      const content = await response.text();
      const receipt = JSON.parse(Buffer.from(response.headers.get("x-countercheck-delivery-receipt"), "base64url").toString("utf8"));
      await process.exited;
      return { status: response.status, content, receipt };
    } catch (error) {
      if (process.child.exitCode === null) process.child.kill();
      throw error;
    }
  }

  const firstProcessDelivery = await requestFromFreshProcess();
  assert.equal(firstProcessDelivery.status, 200);
  assert.equal(firstProcessDelivery.content, '{"fixture":"non-payment-recovery"}');
  assert.equal(firstProcessDelivery.receipt.transactionHash, metadata.transactionHash);
  const restartedProcessDelivery = await requestFromFreshProcess();
  assert.equal(restartedProcessDelivery.status, 200);
  assert.equal(restartedProcessDelivery.content, firstProcessDelivery.content);
  assert.deepEqual(restartedProcessDelivery.receipt, firstProcessDelivery.receipt);

  const verify = createPaymentStateStore(databasePath);
  assert.equal(verify.getSellerFulfillment(requestDigest).state, "settlement_verified_ready");
  verify.close();
});
