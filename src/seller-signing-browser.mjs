import { detectConcordiumProvider } from "@concordium/browser-wallet-api-helpers";

const TESTNET_GENESIS_PREFIX = "4221332d34e1694168c2a0c0b3fd0f27";
const status = document.getElementById("signing-status");
const list = document.getElementById("signing-requests");
const connectButton = document.getElementById("connect-wallet");
const refreshButton = document.getElementById("refresh-requests");
let provider;
let account;

function report(message, kind = "info") {
  status.textContent = message;
  status.dataset.kind = kind;
}

async function connect() {
  try {
    provider ||= await detectConcordiumProvider(5_000);
    const accounts = await provider.requestAccounts();
    const selected = await provider.getSelectedChain();
    if (!Array.isArray(accounts) || accounts.length !== 1 || typeof accounts[0] !== "string"
      || typeof selected !== "string" || !/^[0-9a-f]{64}$/iu.test(selected)
      || selected.slice(0, 32).toLowerCase() !== TESTNET_GENESIS_PREFIX) {
      throw new Error("Connect the seller Registry wallet on Concordium Testnet.");
    }
    account = accounts[0];
    document.getElementById("connected-account").textContent = account;
    report("Testnet wallet connected. Review each receipt and approve only an off-chain message signature.", "success");
    await refresh();
  } catch (error) {
    account = undefined;
    report(error.message || "Could not connect the Concordium Testnet wallet.", "error");
  }
}

async function refresh() {
  list.replaceChildren();
  try {
    const response = await fetch("/fulfillment/signatures/pending", { headers: { accept: "application/json" }, cache: "no-store" });
    const result = await response.json();
    if (!response.ok || !Array.isArray(result.pending)) throw new Error("Pending seller receipts are unavailable.");
    if (!result.pending.length) {
      const item = document.createElement("p");
      item.textContent = "No finalized seller receipts are waiting for a signature.";
      list.append(item);
      return;
    }
    for (const request of result.pending) renderRequest(request);
  } catch (error) {
    report(error.message || "Could not load pending receipts.", "error");
  }
}

function renderRequest(request) {
  const article = document.createElement("article");
  article.className = "signing-request";
  const title = document.createElement("h2");
  title.textContent = "Finalized 1 CCD delivery";
  const facts = document.createElement("p");
  facts.textContent = `Seller account: ${request.signerAccount}\nTransaction: ${request.transactionHash}\nReceipt digest: ${request.receiptDigest}`;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Review and sign receipt";
  button.disabled = !account || account !== request.signerAccount;
  button.addEventListener("click", () => signRequest(request.requestDigest, button));
  article.append(title, facts, button);
  list.append(article);
}

async function signRequest(requestDigest, button) {
  button.disabled = true;
  try {
    if (!provider || !account) throw new Error("Connect the seller Testnet wallet first.");
    const response = await fetch(`/fulfillment/signatures/${encodeURIComponent(requestDigest)}`, { headers: { accept: "application/json" }, cache: "no-store" });
    const request = await response.json();
    if (!response.ok || request.signed || request.signerAccount !== account || !request.message) {
      throw new Error("The receipt changed, was already signed, or belongs to another wallet.");
    }
    const [activeAccounts, activeChain] = await Promise.all([provider.requestAccounts(), provider.getSelectedChain()]);
    if (!activeAccounts?.includes(account) || typeof activeChain !== "string"
      || activeChain.slice(0, 32).toLowerCase() !== TESTNET_GENESIS_PREFIX) {
      throw new Error("The wallet account or Concordium Testnet selection changed. Reconnect before signing.");
    }
    const approved = window.confirm(`Sign receipt digest ${request.receiptDigest} for finalized transaction ${request.transactionHash} as seller account ${request.signerAccount}? This is only an off-chain signature. It does not submit a transaction or spend CCD.`);
    if (!approved) throw new Error("Signing cancelled. No signature was created.");
    const signature = await provider.signMessage(account, request.message);
    const submitted = await fetch(`/fulfillment/signatures/${encodeURIComponent(requestDigest)}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ signature }),
    });
    const result = await submitted.json();
    if (!submitted.ok || !["signed", "already_signed"].includes(result.status)) throw new Error("The seller service rejected the receipt signature.");
    report("Receipt signature verified and stored. The buyer can now retry read-only fulfilment recovery.", "success");
    await refresh();
  } catch (error) {
    report(error.message || "Receipt signing failed.", "error");
    button.disabled = !account;
  }
}

connectButton.addEventListener("click", connect);
refreshButton.addEventListener("click", refresh);
detectConcordiumProvider(1_500).then((wallet) => { provider = wallet; }).catch(() => {});
