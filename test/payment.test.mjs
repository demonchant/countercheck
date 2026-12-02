import test from "node:test";
import assert from "node:assert/strict";
import { challengeMatchesQuote, createQuote, inspectRequirement, parseChallenge, paymentTransaction, readBoundedJsonBody, settlementOutcomeIsUnresolved } from "../src/payment.mjs";

const policy = {
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  asset: "CCD",
  maxSpendMicroCcd: "1000000",
  sellerPayTo: "seller-test-address",
  sponsorAddress: "sponsor-test-address",
  sellerResourceUrl: "https://seller.example.test/resource",
};

function challengeResponse(payload, { status = 402, url = "" } = {}) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
  return { status, url, headers: new Headers({ "payment-required": encoded }) };
}

function paymentRequired(overrides = {}) {
  return { x402Version: 2, resource: { url: policy.sellerResourceUrl }, accepts: [requirement()], ...overrides };
}

test("identity failures block quote authorization before the seller challenge is requested", async (context) => {
  const config = {
    sellerBadge: "seller-badge-fixture",
    buyerBadge: "buyer-badge-fixture",
    accountAddress: "buyer-wallet-fixture",
    sellerPayTo: "seller-wallet-fixture",
    sellerResourceUrl: "https://seller.example.test/resource",
    maxSpendMicroCcd: "1000000",
    paymentsEnabled: true,
  };
  const failures = [
    ["seller endpoint or wallet mismatch", (badge) => badge === config.sellerBadge ? { status: "seller-endpoint-mismatch" } : { status: "verified" }],
    ["buyer Registry mismatch", (badge) => badge === config.buyerBadge ? { status: "unavailable" } : { status: "verified" }],
    ["unverified seller", (badge) => badge === config.sellerBadge ? { status: "unverified" } : { status: "verified" }],
  ];
  for (const [name, inspectBadge] of failures) {
    await context.test(name, async () => {
      let challengeRequests = 0;
      const result = await createQuote("owner-fixture", {
        config,
        inspectBadge,
        requestChallenge: async () => { challengeRequests += 1; return { error: null }; },
      });
      assert.equal(result.status, "blocked");
      assert.equal(challengeRequests, 0, "seller challenge must not be queried after a failed identity check");
    });
  }
});

test("buyer treats every incomplete post-submit result as unresolved until chain and fulfillment checks pass", () => {
  assert.equal(settlementOutcomeIsUnresolved(502, null, false), true);
  assert.equal(settlementOutcomeIsUnresolved(200, { errorReason: "settlement_unresolved" }, false), true);
  assert.equal(settlementOutcomeIsUnresolved(200, { errorReason: "finalization_details_unavailable" }, false), true);
  assert.equal(settlementOutcomeIsUnresolved(200, { success: true }, false), true);
  assert.equal(settlementOutcomeIsUnresolved(200, { success: true }, true), false);
  assert.equal(settlementOutcomeIsUnresolved(402, { errorReason: "invalid_payment" }, false), true);
});

function requirement(feePayer = policy.sponsorAddress) {
  return {
    scheme: "exact",
    network: policy.network,
    asset: policy.asset,
    amount: "1000000",
    payTo: policy.sellerPayTo,
    maxTimeoutSeconds: 300,
    ...(feePayer === undefined ? {} : { extra: { feePayer } }),
  };
}

test("quote validator rejects a missing fee payer", () => {
  const result = inspectRequirement(requirement(null), policy);
  assert.equal(result.ok, false);
  assert.match(result.reason, /fee payer/u);
});

test("quote validator rejects an omitted extra object or omitted required payment fields", async (context) => {
  const cases = [
    ["fee payer extension", (value) => { delete value.extra; }],
    ["scheme", (value) => { delete value.scheme; }],
    ["network", (value) => { delete value.network; }],
    ["asset", (value) => { delete value.asset; }],
    ["amount", (value) => { delete value.amount; }],
    ["recipient", (value) => { delete value.payTo; }],
    ["expiry", (value) => { delete value.maxTimeoutSeconds; }],
  ];
  for (const [name, mutate] of cases) {
    await context.test(name, () => {
      const value = requirement();
      mutate(value);
      assert.equal(inspectRequirement(value, policy).ok, false);
    });
  }
});

test("quote validator rejects a fee payer that differs from the configured sponsor", () => {
  const result = inspectRequirement(requirement("different-testnet-sponsor-address"), policy);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "The quote fee payer does not match the configured sponsor.");
});

test("quote validator accepts the configured sponsor fee payer", () => {
  const result = inspectRequirement(requirement(), policy);
  assert.equal(result.ok, true);
  assert.equal(result.summary.feePayer, policy.sponsorAddress);
  assert.equal(result.summary.amountMicroCcd, "1000000");
});

test("quote validator rejects wrong scheme, network, asset, amount, recipient, expiry, and sponsor", async (context) => {
  const failures = [
    ["wrong scheme", (value) => { value.scheme = "upto"; }],
    ["wrong network", (value) => { value.network = "ccd:mainnet"; }],
    ["non-native asset", (value) => { value.asset = "EURR"; }],
    ["amount above 1 CCD", (value) => { value.amount = "1000001"; }],
    ["zero amount", (value) => { value.amount = "0"; }],
    ["wrong recipient", (value) => { value.payTo = "another-seller"; }],
    ["fractional expiry", (value) => { value.maxTimeoutSeconds = 20.5; }],
    ["too-short expiry", (value) => { value.maxTimeoutSeconds = 5; }],
    ["too-long expiry", (value) => { value.maxTimeoutSeconds = 301; }],
    ["wrong sponsor", (value) => { value.extra.feePayer = "another-sponsor"; }],
  ];
  for (const [name, mutate] of failures) {
    await context.test(name, () => {
      const value = requirement();
      mutate(value);
      assert.equal(inspectRequirement(value, policy).ok, false);
    });
  }
});

test("quote validator rejects a spend cap configured above the hard 1 CCD ceiling", () => {
  const result = inspectRequirement(requirement(), { ...policy, maxSpendMicroCcd: "1000001" });
  assert.equal(result.ok, false);
});

test("challenge parser accepts a constructed x402 v2 402 fixture (not live evidence)", () => {
  const parsed = parseChallenge(challengeResponse(paymentRequired()), policy);
  assert.equal(parsed.summary.amountMicroCcd, "1000000");
  assert.equal(parsed.summary.network, policy.network);
});

test("challenge parser refuses a non-v2 challenge and changed quote terms", async (context) => {
  assert.match(parseChallenge(challengeResponse({ ...paymentRequired(), x402Version: 1 }), policy).error, /v2/u);
  const wrongAmount = requirement(); wrongAmount.amount = "1000001";
  await context.test("challenge above hard cap", () => {
    assert.match(parseChallenge(challengeResponse(paymentRequired({ accepts: [wrongAmount] })), policy).error, /ceiling/u);
  });
  await context.test("non-402 response", () => {
    assert.match(parseChallenge(challengeResponse(paymentRequired(), { status: 200 }), policy).error, /Expected HTTP 402/u);
  });
});

test("challenge resource must exactly match the configured HTTPS origin and resource", async (context) => {
  for (const [name, mutate] of [
    ["missing resource", (value) => { delete value.resource; }],
    ["malformed resource URL", (value) => { value.resource.url = "not a url"; }],
    ["different origin", (value) => { value.resource.url = "https://attacker.example.test/resource"; }],
    ["different path", (value) => { value.resource.url = "https://seller.example.test/other"; }],
    ["URL credentials", (value) => { value.resource.url = "https://seller:secret@seller.example.test/resource"; }],
  ]) {
    await context.test(name, () => {
      const value = paymentRequired(); mutate(value);
      assert.match(parseChallenge(challengeResponse(value), policy).error, /resource/u);
    });
  }
  assert.match(parseChallenge(challengeResponse(paymentRequired(), { url: "https://attacker.example.test/resource" }), policy).error, /origin/u);
});

test("challenge parser bounds the canonical header and rejects unsupported extensions", () => {
  const oversized = { status: 402, headers: new Headers({ "payment-required": "a".repeat(8193) }) };
  assert.match(parseChallenge(oversized, policy).error, /readable/u);
  assert.match(parseChallenge(challengeResponse(paymentRequired({ extensions: { bazaar: {} } })), policy).error, /extensions/u);
  const rawJsonHeader = { status: 402, headers: new Headers({ "payment-required": JSON.stringify(paymentRequired()) }) };
  assert.match(parseChallenge(rawJsonHeader, policy).error, /readable/u);
  const legacyHeader = { status: 402, headers: new Headers({ "x-payment-required": Buffer.from(JSON.stringify(paymentRequired())).toString("base64") }) };
  assert.match(parseChallenge(legacyHeader, policy).error, /readable/u);
});

test("challenge refresh binding includes the full resource, selected requirement and extensions", () => {
  const parsed = parseChallenge(challengeResponse(paymentRequired()), policy);
  const quote = { summary: parsed.summary, requirement: parsed.requirement, challenge: parsed.payload };
  assert.equal(challengeMatchesQuote(parsed, quote), true);
  assert.equal(challengeMatchesQuote({ ...parsed, payload: { ...parsed.payload, resource: { ...parsed.payload.resource, url: "https://seller.example.test/changed" } } }, quote), false);
  assert.equal(challengeMatchesQuote({ ...parsed, requirement: { ...parsed.requirement, maxTimeoutSeconds: 59 } }, quote), false);
});

test("payment response parser accepts Concordium's 32-byte hex hash without a prefix only on successful Testnet response", () => {
  const transaction = "a".repeat(64);
  const encoded = Buffer.from(JSON.stringify({ success: true, network: policy.network, transaction })).toString("base64url");
  const response = new Response(null, { status: 200, headers: { "payment-response": encoded } });
  assert.equal(paymentTransaction(response), transaction);
  const wrongNetwork = new Response(null, { status: 200, headers: { "payment-response": Buffer.from(JSON.stringify({ success: true, network: "ccd:mainnet", transaction })).toString("base64url") } });
  assert.equal(paymentTransaction(wrongNetwork), null);
  const unresolved = new Response(null, { status: 200, headers: { "payment-response": Buffer.from(JSON.stringify({ success: false, network: policy.network, transaction })).toString("base64url") } });
  assert.equal(paymentTransaction(unresolved), null);
});

test("paid resource body parsing is JSON-only and bounded", async () => {
  assert.deepEqual(await readBoundedJsonBody(new Response(JSON.stringify({ paid: true })), 128), { paid: true });
  await assert.rejects(readBoundedJsonBody(new Response("x".repeat(129)), 128), /size limit/u);
  await assert.rejects(readBoundedJsonBody(new Response("{}", { headers: { "content-length": "129" } }), 128), /size limit/u);
});
