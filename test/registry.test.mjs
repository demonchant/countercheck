import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AccountAddress, tokenAddressFromBase58 } from "@concordium/web-sdk";
import { inspectBadge } from "../src/registry.mjs";

const testnet = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const registryBase = "https://registry.example";
const sellerBadge = "JyP9WBwwDBZxrqhuqHWPt";
const buyerBadge = "JyP9WD3R9D4tgxwjcy8jc";
const accountFixture = (byte) => AccountAddress.fromBuffer(new Uint8Array(32).fill(byte)).toString();
const sellerOwner = accountFixture(2);
const buyerOwner = accountFixture(1);
function syntheticCardBytes(bytes, owner) {
  const card = JSON.parse(bytes.toString("utf8"));
  const extension = card.capabilities.extensions.find((item) => item.uri === "https://docs.concordium.com/a2a-extensions/concordium-badge/v1");
  extension.params.owner.account = `${testnet}:${owner}`;
  extension.params.agentWallet = `${testnet}:${owner}`;
  return Buffer.from(JSON.stringify(card));
}
const sellerCardBytes = syntheticCardBytes(await readFile(new URL("../agent-cards/countercheck-seller-1146.json", import.meta.url)), sellerOwner);
const buyerCardBytes = syntheticCardBytes(await readFile(new URL("../agent-cards/countercheck-buyer-1147.json", import.meta.url)), buyerOwner);

function tokenIdFor(badge) {
  const parsed = tokenAddressFromBase58(badge);
  return Buffer.from(parsed.id, "hex").readBigUInt64LE().toString(10);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function createFixture({
  badge = sellerBadge,
  bytes = sellerCardBytes,
  owner = badge === buyerBadge ? buyerOwner : sellerOwner,
  wallet = owner,
  uri = "https://cards.example/agent.json",
  network = "testnet",
  status = "Active",
  checkOverrides = {},
  verifyOverrides = {},
  recordOverrides = {},
  cardResponseStatus = 200,
  cardContentType = "text/plain; charset=utf-8",
  cardFetch = null,
} = {}) {
  const parsed = tokenAddressFromBase58(badge);
  const tokenId = tokenIdFor(badge);
  const contractIndex = Number(parsed.contract.index);
  const contractSubindex = Number(parsed.contract.subindex);
  const hash = sha256(bytes);
  const check = {
    token_id: Number(tokenId),
    token_address: badge,
    agent_uri: uri,
    http_status: 200,
    card_sha256: hash,
    on_chain: { owner_account: owner, status, agent_uri: uri, metadata_hash_hex: hash },
    checks: {
      on_chain_agent_found: true,
      status_active: status === "Active",
      has_agent_uri: true,
      card_fetched: true,
      hash_matches_on_chain: true,
      badge_present: true,
      badge_well_formed: true,
      token_address_matches: true,
      owner_matches: true,
      contracts_match: true,
      extension_conformant: true,
      verify_url_matches: true,
    },
    badge_valid: status === "Active",
    issues: [],
    network,
    expected: { chain: testnet, contracts: { cis8004: `${contractIndex},${contractSubindex}`, cis8: "12801,0" } },
    ...checkOverrides,
  };
  const cardVerification = {
    network,
    token_id: tokenId,
    on_chain_uri: uri,
    on_chain_hash_hex: hash,
    fetched: { http_status: 200, byte_length: bytes.byteLength, sha256_hex: hash },
    match: true,
    ...verifyOverrides,
  };
  const record = {
    network,
    token_address: badge,
    token_id: tokenId,
    owner_account: owner,
    agent_uri: uri,
    metadata_hash_hex: hash,
    agent_wallet: wallet,
    status,
    ...recordOverrides,
  };
  let cardReads = 0;

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname === `/v1/check-badge/${badge}`) return Response.json(check);
    if (url.pathname === `/v1/verify-agent-card/${badge}`) return Response.json(cardVerification);
    if (url.pathname === "/mcp") {
      const payload = JSON.parse(init.body);
      if (payload.method === "initialize") return Response.json({ jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2024-11-05" } });
      if (payload.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (payload.method === "tools/list") return Response.json({
        jsonrpc: "2.0", id: payload.id,
        result: { tools: [{ name: "agent_by_token_address", inputSchema: { properties: { token_address: { type: "string" }, network: { type: "string" } }, required: ["token_address"] } }] },
      });
      if (payload.method === "tools/call") return Response.json({
        jsonrpc: "2.0", id: payload.id,
        result: { isError: false, content: [{ type: "text", text: JSON.stringify(record) }] },
      });
      throw new Error(`Unexpected MCP method ${payload.method}`);
    }
    if (url.href === uri) {
      cardReads += 1;
      const body = cardFetch ? await cardFetch(cardReads, bytes) : bytes;
      return new Response(body, { status: cardResponseStatus, headers: { "content-type": cardContentType } });
    }
    throw new Error(`Unexpected URL ${url.href}`);
  };
  return { fetchImpl, check, cardVerification, record, get cardReads() { return cardReads; } };
}

test("valid seller badge verifies the exact active Registry identity and payment wallet", async () => {
  const fixture = createFixture();
  const result = await inspectBadge(sellerBadge, sellerOwner, {
    fetchImpl: fixture.fetchImpl,
    registryBase,
    expectedResourceUrl: "https://countercheck-seller-1146.onrender.com/resource",
  });
  assert.equal(result.status, "verified", result.message);
  assert.equal(result.binding.badge, sellerBadge);
  assert.equal(result.binding.tokenId, "1146");
  assert.equal(result.binding.owner, sellerOwner);
  assert.equal(result.binding.agentWallet, sellerOwner);
  assert.equal(result.binding.expectedPayTo, sellerOwner);
  assert.equal(result.binding.cardSha256, sha256(sellerCardBytes));
});

test("the buyer badge is independently checked against its own card and Registry record", async () => {
  const fixture = createFixture({ badge: buyerBadge, bytes: buyerCardBytes, owner: buyerOwner });
  const result = await inspectBadge(buyerBadge, buyerOwner, { fetchImpl: fixture.fetchImpl, registryBase });
  assert.equal(result.status, "verified", result.message);
  assert.equal(result.binding.badge, buyerBadge);
  assert.equal(result.binding.tokenId, "1147");
  assert.notEqual(result.binding.badge, sellerBadge);
});

test("an incorrect card hash and exact-byte mutation after a previous check both fail closed", async (t) => {
  await t.test("registered hash mismatch", async () => {
    const fixture = createFixture({ verifyOverrides: { match: false } });
    const result = await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase });
    assert.notEqual(result.status, "verified");
  });
  await t.test("card bytes change between verifications", async () => {
    const changed = Buffer.from(sellerCardBytes);
    changed[changed.length - 2] ^= 1;
    let requestCount = 0;
    const fixture = createFixture({ cardFetch: (count, original) => { requestCount += 1; return count === 1 ? original : changed; } });
    assert.equal((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
    const second = await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase });
    assert.notEqual(second.status, "verified");
    assert.equal(requestCount, 2);
  });
});

test("wallet substitution, owner mismatch, inactive status, and missing record are rejected", async (t) => {
  await t.test("wrong expected seller wallet", async () => {
    const fixture = createFixture();
    const result = await inspectBadge(sellerBadge, buyerOwner, { fetchImpl: fixture.fetchImpl, registryBase });
    assert.equal(result.status, "payee-mismatch");
  });
  await t.test("wrong Registry owner", async () => {
    const fixture = createFixture({ recordOverrides: { owner_account: buyerOwner } });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("inactive agent", async () => {
    const fixture = createFixture({ status: "Revoked" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("missing agent record", async () => {
    const fixture = createFixture({ recordOverrides: { token_address: "different-token" } });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
});

test("seller identity is not payment-authorized when its configured x402 resource differs from its pinned card", async (t) => {
  await t.test("stale registered seller host cannot authorize the current host", async () => {
    const card = JSON.parse(sellerCardBytes.toString("utf8"));
    card.supportedInterfaces[0].url = "https://countercheck-zid6.onrender.com/a2a/seller/v1";
    card.services[0].endpoint = "https://countercheck-zid6.onrender.com/a2a/seller/v1";
    card.services[1].endpoint = "https://countercheck-zid6.onrender.com/resource";
    const fixture = createFixture({ bytes: Buffer.from(JSON.stringify(card, null, 2)) });
    const result = await inspectBadge(sellerBadge, sellerOwner, {
      fetchImpl: fixture.fetchImpl,
      registryBase,
      expectedResourceUrl: "https://countercheck-seller-1146.onrender.com/resource",
    });
    assert.equal(result.status, "seller-endpoint-mismatch");
    assert.equal(result.registeredResourceUrl, "https://countercheck-zid6.onrender.com/resource");
  });
  await t.test("ambiguous x402 service declarations cannot authorize", async () => {
    const card = JSON.parse(sellerCardBytes.toString("utf8"));
    card.services.push({ ...card.services[1] });
    const fixture = createFixture({ bytes: Buffer.from(JSON.stringify(card, null, 2)) });
    const result = await inspectBadge(sellerBadge, sellerOwner, {
      fetchImpl: fixture.fetchImpl,
      registryBase,
      expectedResourceUrl: "https://countercheck-seller-1146.onrender.com/resource",
    });
    assert.equal(result.status, "seller-endpoint-mismatch");
  });
});

test("wrong NFT, Registry contract, or network cannot verify", async (t) => {
  await t.test("wrong returned NFT", async () => {
    const fixture = createFixture({ checkOverrides: { token_id: 1147 } });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("wrong returned Registry contract", async () => {
    const fixture = createFixture({ checkOverrides: { expected: { chain: testnet, contracts: { cis8004: "12803,0" } } } });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("wrong network", async () => {
    const fixture = createFixture({ network: "mainnet" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
});

test("malformed, ambiguous, stale, or incorrectly declared card identity is rejected", async (t) => {
  await t.test("malformed Registry response", async () => {
    const fixture = createFixture({ checkOverrides: { checks: { status_active: true } } });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("duplicate Concordium badge extension", async () => {
    const card = JSON.parse(sellerCardBytes.toString("utf8"));
    card.capabilities.extensions.push(card.capabilities.extensions[0]);
    const bytes = Buffer.from(JSON.stringify(card, null, 2));
    const fixture = createFixture({ bytes });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("seller card presents a different badge", async () => {
    const card = JSON.parse(sellerCardBytes.toString("utf8"));
    card.capabilities.extensions[0].params.tokenAddress = `${testnet}/cis-2:${buyerBadge}`;
    const bytes = Buffer.from(JSON.stringify(card, null, 2));
    const fixture = createFixture({ bytes });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("buyer card presents seller badge", async () => {
    const card = JSON.parse(buyerCardBytes.toString("utf8"));
    card.capabilities.extensions[0].params.tokenAddress = `${testnet}/cis-2:${sellerBadge}`;
    const bytes = Buffer.from(JSON.stringify(card, null, 2));
    const fixture = createFixture({ badge: buyerBadge, bytes, owner: buyerOwner });
    assert.notEqual((await inspectBadge(buyerBadge, buyerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("missing or malformed operational capability flags", async () => {
    const card = JSON.parse(sellerCardBytes.toString("utf8"));
    delete card.active;
    card.x402Support = "false";
    const fixture = createFixture({ bytes: Buffer.from(JSON.stringify(card, null, 2)) });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
});

test("invalid or unreachable Agent Card URI and Registry timeout fail closed", async (t) => {
  await t.test("non-HTTPS registered URI", async () => {
    const fixture = createFixture({ uri: "http://cards.example/agent.json" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("private or local URI", async () => {
    const fixture = createFixture({ uri: "https://127.0.0.1/agent.json" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("IPv6 literal URI", async () => {
    const fixture = createFixture({ uri: "https://[::1]/agent.json" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("unreachable card endpoint", async () => {
    const fixture = createFixture({ cardResponseStatus: 503 });
    assert.equal((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "unavailable");
  });
  await t.test("unsupported card content type", async () => {
    const fixture = createFixture({ cardContentType: "application/octet-stream" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("malformed card JSON", async () => {
    const fixture = createFixture({ bytes: Buffer.from("{"), cardContentType: "application/json" });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("oversized card bytes", async () => {
    const fixture = createFixture({ cardFetch: () => Buffer.alloc(65 * 1024, 0x20) });
    assert.notEqual((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "verified");
  });
  await t.test("oversized Registry response", async () => {
    const fixture = createFixture({ checkOverrides: { large_untrusted_field: "x".repeat(270 * 1024) } });
    assert.equal((await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase })).status, "unavailable");
  });
  await t.test("Registry timeout", async () => {
    const result = await inspectBadge(sellerBadge, sellerOwner, { registryBase, fetchImpl: async () => { throw new DOMException("timed out", "TimeoutError"); } });
    assert.equal(result.status, "unavailable");
  });
});

test("verification is never cached and rejects a stale result after the card changes", async () => {
  const fixture = createFixture();
  const first = await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase });
  const second = await inspectBadge(sellerBadge, sellerOwner, { fetchImpl: fixture.fetchImpl, registryBase });
  assert.equal(first.status, "verified");
  assert.equal(second.status, "verified");
  assert.notEqual(first.checkedAt, undefined);
  assert.equal(fixture.cardReads, 2);
});
