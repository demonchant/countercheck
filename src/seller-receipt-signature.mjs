import * as SDK from "@concordium/web-sdk";
import { digestJson, verifyDeliveryReceipt } from "./seller-fulfillment.mjs";

const SIGNATURE_DOMAIN = "Countercheck seller delivery receipt v1";

/** Domain-separated message signed by the Concordium account in the verified seller Agent Card. */
export function deliveryReceiptSigningMessage(receipt) {
  if (!receipt || Array.isArray(receipt) || typeof receipt !== "object") return null;
  const { receiptDigest, ...unsigned } = receipt;
  if (typeof receiptDigest !== "string" || !/^[0-9a-f]{64}$/iu.test(receiptDigest)
    || digestJson(unsigned) !== receiptDigest.toLowerCase()) return null;
  return `${SIGNATURE_DOMAIN}\n${receiptDigest.toLowerCase()}`;
}

/**
 * Verify seller provenance against fresh Concordium account credentials.
 * expected.sellerWallet must come from an independent, current CIS-8004 Registry read.
 */
export async function verifySellerSignedDeliveryReceipt({ content, envelope, expected, accountInfo, sellerIdentityVerification }) {
  const fields = new Set(["version", "signerAccount", "receipt", "signature"]);
  if (!envelope || Array.isArray(envelope) || typeof envelope !== "object"
    || Object.keys(envelope).length !== fields.size || Object.keys(envelope).some((field) => !fields.has(field))
    || envelope.version !== 1 || envelope.signerAccount !== expected?.sellerWallet
    || !envelope.signature || Array.isArray(envelope.signature) || typeof envelope.signature !== "object"
    || !accountInfo || !accountInfo.accountAddress || !accountInfo.accountCredentials
    || sellerIdentityVerification?.status !== "verified" || sellerIdentityVerification.active !== true
    || sellerIdentityVerification.binding?.network !== "testnet"
    || sellerIdentityVerification.binding?.badge !== expected?.sellerBadge
    || sellerIdentityVerification.binding?.agentWallet !== expected?.sellerWallet) return false;

  let registeredAddress;
  let accountInfoAddress;
  try {
    registeredAddress = SDK.AccountAddress.fromBase58(expected.sellerWallet);
    accountInfoAddress = accountInfo.accountAddress.toString();
  } catch { return false; }
  if (accountInfoAddress !== expected.sellerWallet) return false;
  if (!verifyDeliveryReceipt({ content, receipt: envelope.receipt, expected })) return false;
  const message = deliveryReceiptSigningMessage(envelope.receipt);
  if (!message) return false;
  try {
    return await SDK.verifyMessageSignature(message, envelope.signature, {
      accountAddress: registeredAddress,
      accountThreshold: accountInfo.accountThreshold,
      accountCredentials: accountInfo.accountCredentials,
    });
  } catch { return false; }
}
