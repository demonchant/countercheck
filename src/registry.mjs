import { AccountAddress, tokenAddressFromBase58 } from "@concordium/web-sdk";
import { isIP } from "node:net";
import { config } from "./config.mjs";

const timeoutMs = 8_000;
const maxJsonBytes = 256 * 1024;
const maxCardBytes = 64 * 1024;
const testnetChain = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const cis8004Index = 12802;
const cis8Index = 12801;
const badgeExtensionUri = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1";

function safeCardUri(value) {
  try {
    const uri = new URL(value);
    const host = uri.hostname.toLowerCase();
    if (uri.protocol !== "https:" || uri.username || uri.password || uri.hash) return null;
    if (isIP(host.replace(/^\[|\]$/gu, ""))) return null;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
    if (/^(?:127\.|10\.|192\.168\.|169\.254\.|0\.)/u.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./u.test(host)) return null;
    if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return null;
    return uri;
  } catch {
    return null;
  }
}

async function readBounded(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error("response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function contentType(response) {
  return (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
}

async function readJsonResponse(response, { maxBytes = maxJsonBytes, allowedTypes = ["application/json"] } = {}) {
  if (!allowedTypes.includes(contentType(response))) throw new Error("invalid_content_type");
  const bytes = await readBounded(response, maxBytes);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const body = await readJsonResponse(response);
  return { response, body };
}

function parseMcpPayload(raw, type) {
  if (type === "application/json") return JSON.parse(raw);
  if (type !== "text/event-stream") throw new Error("invalid_mcp_content_type");
  const data = raw.split(/\r?\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  for (const value of data.reverse()) {
    try { return JSON.parse(value); } catch { /* Ignore non-JSON event frames. */ }
  }
  throw new Error("invalid_mcp_response");
}

async function callRegistryRecord(fetchImpl, registryBase, badge) {
  const endpoint = `${registryBase}/mcp`;
  const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
  let protocolVersion = "2025-03-26";
  let sessionId;
  let requestId = 0;

  const request = async (method, params = {}, notification = false) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        ...headers,
        ...(method === "initialize" ? {} : { "mcp-protocol-version": protocolVersion }),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(!notification ? { id: ++requestId } : {}),
        method,
        params,
      }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    sessionId ||= response.headers.get("mcp-session-id") || undefined;
    if (notification) {
      if (!response.ok) throw new Error("registry_mcp_unavailable");
      await response.body?.cancel();
      return null;
    }
    const payload = parseMcpPayload(
      new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(response, maxJsonBytes)),
      contentType(response),
    );
    if (!response.ok || payload?.error) throw new Error("registry_mcp_unavailable");
    return payload?.result;
  };

  const initialized = await request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "countercheck", version: "0.1.0" },
  });
  if (typeof initialized?.protocolVersion !== "string") throw new Error("invalid_registry_mcp_initialize");
  protocolVersion = initialized.protocolVersion;
  await request("notifications/initialized", {}, true);
  const listed = await request("tools/list");
  const tool = listed?.tools?.filter((candidate) => candidate?.name === "agent_by_token_address");
  if (tool?.length !== 1) throw new Error("registry_record_tool_missing_or_ambiguous");
  const schema = tool[0].inputSchema;
  if (!schema?.properties?.token_address || !schema?.properties?.network || !schema.required?.includes("token_address")) {
    throw new Error("registry_record_tool_schema_changed");
  }
  const result = await request("tools/call", {
    name: "agent_by_token_address",
    arguments: { token_address: badge, network: "testnet" },
  });
  if (result?.isError === true) throw new Error("registry_record_lookup_failed");
  if (result?.isError !== false) throw new Error("invalid_registry_record_result");
  const text = result.content?.filter((item) => item?.type === "text");
  if (text?.length !== 1 || typeof text[0].text !== "string") throw new Error("ambiguous_registry_record_result");
  const record = JSON.parse(text[0].text);
  if (!record || Array.isArray(record) || typeof record !== "object") throw new Error("invalid_registry_record");
  return record;
}

function parsedBadge(badge) {
  const parsed = tokenAddressFromBase58(badge);
  const contractIndex = Number(parsed.contract.index);
  const contractSubindex = Number(parsed.contract.subindex);
  const tokenIdBytes = Buffer.from(parsed.id, "hex");
  if (tokenIdBytes.length !== 8) throw new Error("invalid_badge_token_id");
  const tokenId = tokenIdBytes.readBigUInt64LE().toString(10);
  if (!Number.isSafeInteger(contractIndex) || !Number.isSafeInteger(contractSubindex)) throw new Error("invalid_badge_contract");
  return { contractIndex, contractSubindex, tokenId };
}

function accountField(value) {
  if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{30,80}$/u.test(value)) return false;
  try { AccountAddress.fromBase58(value); return true; }
  catch { return false; }
}

function normalizedHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/iu.test(value) ? value.toLowerCase() : null;
}

function cardIdentityMatches(card, { badge, tokenId, owner, wallet }) {
  if (!card || Array.isArray(card) || typeof card !== "object") return false;
  if (card.type !== "https://eips.ethereum.org/EIPS/eip-8004#registration-v1") return false;
  if (typeof card.active !== "boolean" || typeof card.x402Support !== "boolean") return false;
  if (!Array.isArray(card.registrations) || card.registrations.length !== 1) return false;
  if (card.registrations[0]?.agentId !== Number(tokenId) || card.registrations[0]?.agentRegistry !== `${testnetChain}:${cis8004Index}.0`) return false;
  const extensions = card.capabilities?.extensions;
  if (!Array.isArray(extensions)) return false;
  const badgeExtensions = extensions.filter((extension) => extension?.uri === badgeExtensionUri);
  if (badgeExtensions.length !== 1) return false;
  const params = badgeExtensions[0].params;
  if (params?.tokenAddress !== `${testnetChain}/cis-2:${badge}`) return false;
  if (params?.owner?.account !== `${testnetChain}:${owner}`) return false;
  if (params?.agentWallet !== `${testnetChain}:${wallet}`) return false;
  if (params?.contracts?.cis8004 !== `${testnetChain}:${cis8004Index}.0`) return false;
  if (params?.contracts?.cis8 !== `${testnetChain}:${cis8Index}.0`) return false;
  return true;
}

function canonicalHttpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

function checkRecordMatches(check, { badge, tokenId, contractIndex, contractSubindex }) {
  if (!check || Array.isArray(check) || typeof check !== "object") return false;
  if (check.network !== "testnet" || check.token_address !== badge || String(check.token_id) !== tokenId) return false;
  if (check.badge_valid !== true || !Array.isArray(check.issues) || check.issues.length !== 0) return false;
  if (check.http_status !== 200) return false;
  if (check.expected?.chain !== testnetChain) return false;
  if (check.expected?.contracts?.cis8004 !== `${contractIndex},${contractSubindex}` ||
    check.expected?.contracts?.cis8 !== `${cis8Index},0`) return false;
  const checks = check.checks;
  const requiredChecks = [
    "on_chain_agent_found", "status_active", "has_agent_uri", "card_fetched",
    "hash_matches_on_chain", "badge_present", "badge_well_formed", "token_address_matches",
    "owner_matches", "contracts_match", "extension_conformant", "verify_url_matches",
  ];
  return requiredChecks.every((name) => checks?.[name] === true);
}

export async function inspectBadge(badge, expectedPayTo = "", options = {}) {
  if (typeof badge !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{12,120}$/u.test(badge)) {
    return { status: "invalid-input", message: "Enter a Concordium Agent Registry badge token address." };
  }
  const fetchImpl = options.fetchImpl || fetch;
  const registryBase = options.registryBase || config.registryBase;
  let parsed;
  try {
    parsed = parsedBadge(badge);
    if (parsed.contractIndex !== cis8004Index || parsed.contractSubindex !== 0) {
      return { status: "unverified", message: "The badge does not identify the trusted Testnet CIS-8004 contract." };
    }
  } catch {
    return { status: "invalid-input", message: "The badge is not a valid Concordium CIS-2 token address." };
  }

  try {
    const encoded = encodeURIComponent(badge);
    const [checkResult, cardResult, chainRecord] = await Promise.all([
      getJson(fetchImpl, `${registryBase}/v1/check-badge/${encoded}?network=testnet`),
      getJson(fetchImpl, `${registryBase}/v1/verify-agent-card/${encoded}?network=testnet`),
      callRegistryRecord(fetchImpl, registryBase, badge),
    ]);
    if (!checkResult.response.ok || !cardResult.response.ok) {
      return { status: "unavailable", message: `Registry check did not complete (badge ${checkResult.response.status}, card ${cardResult.response.status}).` };
    }
    const check = checkResult.body;
    const cardVerification = cardResult.body;
    if (!checkRecordMatches(check, { badge, ...parsed })) {
      return { status: "unverified", message: "The Registry response did not prove this exact active Testnet NFT. Payment is blocked." };
    }

    const onChain = check.on_chain;
    const metadataHash = normalizedHash(onChain?.metadata_hash_hex);
    const registryUri = safeCardUri(onChain?.agent_uri);
    const owner = onChain?.owner_account;
    if (onChain?.status !== "Active") return { status: "revoked", message: "The Registry entry is not active. Payment is blocked." };
    if (!metadataHash || !registryUri || !accountField(owner)) {
      return { status: "unverified", message: "The Registry returned malformed or ambiguous identity metadata. Payment is blocked." };
    }
    if (cardVerification?.network !== "testnet" || String(cardVerification?.token_id) !== parsed.tokenId ||
      cardVerification?.match !== true || cardVerification?.on_chain_uri !== registryUri.href ||
      normalizedHash(cardVerification?.on_chain_hash_hex) !== metadataHash ||
      normalizedHash(cardVerification?.fetched?.sha256_hex) !== metadataHash ||
      cardVerification?.fetched?.http_status !== 200 ||
      !Number.isSafeInteger(cardVerification?.fetched?.byte_length)) {
      return { status: "unverified", message: "The Registry card verification did not match this exact NFT, URI, and hash. Payment is blocked." };
    }

    if (chainRecord?.network !== "testnet" || chainRecord?.token_address !== badge ||
      String(chainRecord?.token_id) !== parsed.tokenId || chainRecord?.status !== "Active" ||
      chainRecord?.owner_account !== owner || chainRecord?.agent_uri !== registryUri.href ||
      normalizedHash(chainRecord?.metadata_hash_hex) !== metadataHash || !accountField(chainRecord?.agent_wallet)) {
      return { status: "unverified", message: "The live CIS-8004 record did not match the Registry response. Payment is blocked." };
    }
    const wallet = chainRecord.agent_wallet;

    const cardResponse = await fetchImpl(registryUri.href, {
      headers: { accept: "application/json, text/plain" },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!cardResponse.ok) return { status: "unavailable", message: "The registered Agent Card could not be retrieved. Payment is blocked." };
    if (!["application/json", "text/plain"].includes(contentType(cardResponse))) {
      return { status: "unverified", message: "The registered Agent Card has an unsupported content type. Payment is blocked." };
    }
    const cardBytes = await readBounded(cardResponse, maxCardBytes);
    const hashBytes = await crypto.subtle.digest("SHA-256", cardBytes);
    const exactHash = [...new Uint8Array(hashBytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (cardBytes.byteLength !== cardVerification.fetched.byte_length || exactHash !== metadataHash) {
      return { status: "unverified", message: "The exact registered Agent Card bytes do not match the on-chain hash. Payment is blocked.", cardMatches: false };
    }
    let parsedCard;
    try { parsedCard = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(cardBytes)); }
    catch { return { status: "unverified", message: "The registered Agent Card is not valid UTF-8 JSON. Payment is blocked." }; }
    if (!cardIdentityMatches(parsedCard, { badge, tokenId: parsed.tokenId, owner, wallet })) {
      return { status: "unverified", message: "The Agent Card identity fields do not match the live Registry record. Payment is blocked." };
    }
    if (expectedPayTo && expectedPayTo !== wallet) {
      return { status: "payee-mismatch", message: "The x402 recipient does not match the registered agentWallet. Payment is blocked.", recipientMatches: false };
    }
    const services = Array.isArray(parsedCard.services) ? parsedCard.services : [];
    const x402Services = services.filter((service) => service?.name === "x402");
    if (options.expectedResourceUrl) {
      const expectedResourceUrl = canonicalHttpsUrl(options.expectedResourceUrl);
      const registeredResourceUrl = x402Services.length === 1 ? canonicalHttpsUrl(x402Services[0].endpoint) : null;
      if (!expectedResourceUrl || !registeredResourceUrl || registeredResourceUrl !== expectedResourceUrl) {
        return {
          status: "seller-endpoint-mismatch",
          message: "The configured x402 resource is not the unique HTTPS endpoint advertised by this Registry-pinned seller card. Payment is blocked.",
          recipientMatches: expectedPayTo ? true : null,
          registeredResourceUrl,
          expectedResourceUrl: expectedResourceUrl || null,
        };
      }
    }

    const checkedAt = new Date().toISOString();
    return {
      status: "verified",
      message: "The exact active Testnet NFT, owner, URI, card bytes/hash, and registered payment wallet were independently checked.",
      active: true,
      cardMatches: true,
      onchainWallet: wallet,
      recipientMatches: expectedPayTo ? true : null,
      checkedAt,
      evidenceUrl: `${registryBase}/v1/check-badge/${encoded}?network=testnet`,
      binding: {
        network: "testnet",
        badge,
        tokenId: parsed.tokenId,
        contract: `${parsed.contractIndex},${parsed.contractSubindex}`,
        owner,
        agentWallet: wallet,
        agentUri: registryUri.href,
        cardSha256: exactHash,
        expectedPayTo: expectedPayTo || null,
        registeredServices: services.map(({ name, endpoint, version }) => ({ name, endpoint, version })),
        expectedResourceUrl: options.expectedResourceUrl || null,
        checkedAt,
      },
    };
  } catch (error) {
    return {
      status: "unavailable",
      message: error?.name === "TimeoutError" || error?.name === "AbortError"
        ? "Registry or Agent Card verification timed out. No payment was made."
        : "Registry or Agent Card verification is unavailable or malformed. No payment was made.",
    };
  }
}
