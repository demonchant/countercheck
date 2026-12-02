import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const BUYER_TRANSITIONS = Object.freeze({
  dispatch_unknown: new Set(["settlement_unknown", "settlement_verified_fulfillment_pending", "paid_and_fulfilled", "rejected_verified"]),
  settlement_unknown: new Set(["settlement_unknown", "settlement_verified_fulfillment_pending", "paid_and_fulfilled", "rejected_verified"]),
  settlement_verified_fulfillment_pending: new Set(["settlement_verified_fulfillment_pending", "paid_and_fulfilled"]),
  paid_and_fulfilled: new Set(),
  rejected_verified: new Set(),
});

function hashOwner(ownerId) {
  return ownerId ? createHash("sha256").update(String(ownerId)).digest("hex") : null;
}

function json(value) { return JSON.stringify(value); }
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

/**
 * Durable, single-host SQLite journal. SQLite serializes BEGIN IMMEDIATE writers
 * across connections/processes sharing this file. This is not a multi-host DB.
 */
export function createPaymentStateStore(path) {
  if (typeof path !== "string" || !path.trim()) throw new TypeError("A persistent payment state path is required.");
  const file = resolve(path);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 5_000 });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS buyer_payment_intents (
      id TEXT PRIMARY KEY,
      owner_hash TEXT,
      transaction_hash TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('dispatch_unknown','settlement_unknown','settlement_verified_fulfillment_pending','paid_and_fulfilled','rejected_verified')),
      record_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS buyer_payment_state_idx ON buyer_payment_intents(state, created_at);
    CREATE TABLE IF NOT EXISTS seller_fulfillments (
      request_digest TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('settlement_unknown','settlement_verified_ready','delivery_unknown')),
      record_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seller_receipt_signatures (
      request_digest TEXT PRIMARY KEY REFERENCES seller_fulfillments(request_digest),
      signer_account TEXT NOT NULL,
      signature_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try { const result = work(); db.exec("COMMIT"); return result; }
    catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
  }

  function buyerRecord(row) { return row ? JSON.parse(row.record_json) : null; }
  function sellerRecord(row) { return row ? JSON.parse(row.record_json) : null; }

  function claimBuyerIntent(fields) {
    if (!fields || typeof fields.id !== "string" || !/^[0-9a-f]{64}$/iu.test(fields.transactionHash || "")
      || fields.network !== TESTNET || fields.asset !== "CCD" || fields.amountMicroCcd !== "1000000"
      || !fields.buyer || !fields.seller || !fields.sponsor) {
      throw new TypeError("A payment intent requires an id and locally computed transaction hash.");
    }
    return transaction(() => {
      const blocking = db.prepare("SELECT id FROM buyer_payment_intents WHERE state NOT IN ('paid_and_fulfilled','rejected_verified') LIMIT 1").get();
      if (blocking) return { claimed: false, blockingIntentId: blocking.id };
      const now = new Date().toISOString();
      const record = { ...fields, ownerAuthorizationHash: hashOwner(fields.ownerId), ownerId: undefined, state: "dispatch_unknown", createdAt: now, updatedAt: now };
      delete record.ownerId;
      try {
        db.prepare("INSERT INTO buyer_payment_intents(id, owner_hash, transaction_hash, state, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(fields.id, hashOwner(fields.ownerId), fields.transactionHash.toLowerCase(), record.state, json(record), now, now);
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_PRIMARYKEY" || error.code === "SQLITE_CONSTRAINT_UNIQUE") return { claimed: false, blockingIntentId: fields.id };
        throw error;
      }
      return { claimed: true, record };
    });
  }

  function updateBuyerIntent(id, state, details = {}) {
    if (!BUYER_TRANSITIONS[state]) throw new TypeError("Unsupported buyer payment state.");
    const mutable = new Set(["chainReadbackVerified", "blockHash", "fulfillmentReceiptId", "responseDigest", "sellerReceiptDigest", "outcome"]);
    if (!details || typeof details !== "object" || Object.keys(details).some((key) => !mutable.has(key))) {
      throw new TypeError("Only settlement evidence fields may change after a buyer intent is claimed.");
    }
    return transaction(() => {
      const row = db.prepare("SELECT state, record_json FROM buyer_payment_intents WHERE id = ?").get(id);
      if (!row) return null;
      if (!BUYER_TRANSITIONS[row.state]?.has(state)) throw new Error(`Invalid payment state transition: ${row.state} -> ${state}`);
      const record = { ...JSON.parse(row.record_json), ...details, state, updatedAt: new Date().toISOString() };
      db.prepare("UPDATE buyer_payment_intents SET state = ?, record_json = ?, updated_at = ? WHERE id = ? AND state = ?")
        .run(state, json(record), record.updatedAt, id, row.state);
      return record;
    });
  }

  function getBuyerIntent(id, ownerId) {
    const row = db.prepare("SELECT owner_hash, record_json FROM buyer_payment_intents WHERE id = ?").get(id);
    if (!row || (ownerId && row.owner_hash !== hashOwner(ownerId))) return null;
    return buyerRecord(row);
  }

  function listBuyerIntents(ownerId) {
    const records = db.prepare("SELECT owner_hash, record_json FROM buyer_payment_intents ORDER BY created_at").all();
    return records.filter((row) => !ownerId || row.owner_hash === hashOwner(ownerId)).map(buyerRecord);
  }

  function findBlockingBuyerIntent(ownerId) {
    const row = db.prepare("SELECT record_json FROM buyer_payment_intents WHERE state NOT IN ('paid_and_fulfilled','rejected_verified') ORDER BY created_at LIMIT 1").get();
    const record = buyerRecord(row);
    return record && (!ownerId || record.ownerAuthorizationHash === hashOwner(ownerId)) ? record : null;
  }

  function claimSellerFulfillment(requestDigest, metadata = {}) {
    if (!/^[0-9a-f]{64}$/iu.test(requestDigest || "") || metadata.network !== TESTNET
      || !/^[0-9a-f]{64}$/iu.test(metadata.transactionHash || "") || !metadata.sender || !metadata.sponsor
      || !metadata.recipient || metadata.amountMicroCcd !== "1000000" || metadata.asset !== "CCD") {
      throw new TypeError("Seller intent requires a Testnet request digest/hash, parties, native asset and exact 1 CCD amount.");
    }
    return transaction(() => {
      const prior = db.prepare("SELECT state, record_json FROM seller_fulfillments WHERE request_digest = ?").get(requestDigest);
      if (prior) return { claimed: false, state: prior.state, record: sellerRecord(prior) };
      const now = new Date().toISOString();
      const record = { id: randomUUID(), requestDigest: requestDigest.toLowerCase(), state: "settlement_unknown", metadata, createdAt: now, updatedAt: now };
      db.prepare("INSERT INTO seller_fulfillments(request_digest,state,record_json,created_at,updated_at) VALUES(?,?,?,?,?)")
        .run(record.requestDigest, record.state, json(record), now, now);
      return { claimed: true, state: record.state, record };
    });
  }

  function updateSellerFulfillment(requestDigest, state, details = {}) {
    if (!["settlement_unknown", "settlement_verified_ready", "delivery_unknown"].includes(state)) throw new TypeError("Unsupported seller fulfilment state.");
    if (state === "settlement_verified_ready") {
      const evidence = details.chainVerification;
      const receipt = details.receipt;
      const unsignedReceipt = receipt && Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== "receiptDigest"));
      if (evidence?.status !== "verified" || evidence.network !== "ccd:4221332d34e1694168c2a0c0b3fd0f27"
        || !/^[0-9a-f]{64}$/iu.test(evidence.transactionHash || "")
        || !evidence.sender || !evidence.recipient || !evidence.sponsor || !evidence.blockHash || evidence.amountMicroCcd !== "1000000"
        || typeof details.content !== "string" || typeof receipt !== "object"
        || receipt?.transactionHash !== evidence.transactionHash || receipt?.network !== evidence.network
        || receipt?.sender !== evidence.sender || receipt?.recipient !== evidence.recipient || receipt?.sponsor !== evidence.sponsor
        || receipt?.buyer !== evidence.sender || !receipt?.buyerBadge
        || receipt?.blockHash !== evidence.blockHash || receipt?.amountMicroCcd !== evidence.amountMicroCcd
        || receipt?.requestDigest !== requestDigest || !receipt?.sellerBadge || receipt?.sellerWallet !== evidence.recipient
        || receipt?.contentSha256 !== createHash("sha256").update(details.content).digest("hex")
        || receipt?.receiptDigest !== createHash("sha256").update(canonicalJson(unsignedReceipt)).digest("hex")) {
        throw new Error("A fulfilment artifact requires verified final Testnet evidence and a digest-matching delivery receipt.");
      }
    }
    return transaction(() => {
      const row = db.prepare("SELECT state,record_json FROM seller_fulfillments WHERE request_digest = ?").get(requestDigest);
      if (!row) return null;
      if (state === "settlement_verified_ready") {
        const metadata = JSON.parse(row.record_json).metadata;
        const evidence = details.chainVerification;
        if (metadata?.transactionHash !== evidence?.transactionHash || metadata?.network !== evidence?.network
          || metadata?.sender !== evidence?.sender || metadata?.recipient !== evidence?.recipient
          || metadata?.sponsor !== evidence?.sponsor || metadata?.amountMicroCcd !== evidence?.amountMicroCcd
          || metadata?.asset !== "CCD") {
          throw new Error("Finality evidence must match the immutable seller payment intent.");
        }
      }
      if (row.state === "settlement_verified_ready" && state !== row.state) throw new Error("A ready fulfilment receipt is immutable.");
      const record = { ...JSON.parse(row.record_json), ...details, state, updatedAt: new Date().toISOString() };
      db.prepare("UPDATE seller_fulfillments SET state=?,record_json=?,updated_at=? WHERE request_digest=? AND state=?")
        .run(state, json(record), record.updatedAt, requestDigest, row.state);
      return record;
    });
  }

  function getSellerFulfillment(requestDigest) {
    return sellerRecord(db.prepare("SELECT record_json FROM seller_fulfillments WHERE request_digest = ?").get(requestDigest));
  }

  function getSellerReceiptSignature(requestDigest) {
    const row = db.prepare("SELECT signer_account,signature_json,created_at FROM seller_receipt_signatures WHERE request_digest = ?").get(requestDigest);
    return row ? { signerAccount: row.signer_account, signature: JSON.parse(row.signature_json), createdAt: row.created_at } : null;
  }

  function listSellerReceiptsAwaitingSignature() {
    return db.prepare(`SELECT f.record_json FROM seller_fulfillments f
      LEFT JOIN seller_receipt_signatures s ON s.request_digest=f.request_digest
      WHERE f.state='settlement_verified_ready' AND s.request_digest IS NULL ORDER BY f.created_at LIMIT 50`).all()
      .map((row) => sellerRecord(row));
  }

  function addSellerReceiptSignature(requestDigest, signerAccount, signature) {
    if (!/^[0-9a-f]{64}$/iu.test(requestDigest || "") || typeof signerAccount !== "string"
      || !signature || Array.isArray(signature) || typeof signature !== "object") {
      throw new TypeError("A seller receipt signature requires a request digest, account and account signature.");
    }
    const credentials = Object.entries(signature);
    if (!credentials.length || credentials.length > 32 || credentials.some(([credential, keys]) =>
      !/^\d+$/u.test(credential) || !keys || Array.isArray(keys) || typeof keys !== "object"
      || !Object.keys(keys).length || Object.entries(keys).length > 32
      || Object.entries(keys).some(([key, value]) => !/^\d+$/u.test(key) || typeof value !== "string" || !/^[0-9a-f]{128}$/iu.test(value)))) {
      throw new TypeError("The seller receipt signature has an invalid Concordium account-signature shape.");
    }
    return transaction(() => {
      const record = getSellerFulfillment(requestDigest);
      if (!record || record.state !== "settlement_verified_ready" || !record.receipt
        || record.receipt.sellerWallet !== signerAccount || record.receipt.requestDigest !== requestDigest) {
        return { status: "not_signable" };
      }
      const prior = getSellerReceiptSignature(requestDigest);
      if (prior) {
        return prior.signerAccount === signerAccount && json(prior.signature) === json(signature)
          ? { status: "already_signed", signature: prior }
          : { status: "signature_conflict" };
      }
      const createdAt = new Date().toISOString();
      db.prepare("INSERT INTO seller_receipt_signatures(request_digest,signer_account,signature_json,created_at) VALUES(?,?,?,?)")
        .run(requestDigest, signerAccount, json(signature), createdAt);
      return { status: "signed", signature: { signerAccount, signature, createdAt } };
    });
  }

  return Object.freeze({
    claimBuyerIntent, updateBuyerIntent, getBuyerIntent, listBuyerIntents, findBlockingBuyerIntent,
    claimSellerFulfillment, updateSellerFulfillment, getSellerFulfillment,
    getSellerReceiptSignature, listSellerReceiptsAwaitingSignature, addSellerReceiptSignature,
    close: () => db.close(),
  });
}
