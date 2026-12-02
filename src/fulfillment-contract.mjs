export const COUNTERCHECK_PAID_RESOURCE = Object.freeze({
  resource: "Countercheck Testnet demonstration resource",
  paid: true,
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
});

export function isExpectedPaidResourceBody(body) {
  return body && typeof body === "object" && !Array.isArray(body)
    && body.resource === COUNTERCHECK_PAID_RESOURCE.resource
    && body.paid === true
    && body.network === COUNTERCHECK_PAID_RESOURCE.network
    && Object.keys(body).every((key) => key === "resource" || key === "paid" || key === "network");
}
