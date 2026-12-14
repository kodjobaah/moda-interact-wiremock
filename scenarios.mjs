const outcomes = {
  activate: { from: ["pending"], to: "active", topic: "activated", paid: true },
  switch: { from: ["active"], to: "active", topic: "updated" },
  renew: {
    from: ["active", "paused"],
    to: "active",
    topic: "renewed",
    paid: true,
  },
  pause: { from: ["active"], to: "paused", topic: "paused" },
  cancel: { from: ["cancel-requested"], to: "canceled", topic: "canceled" },
  "term-end": {
    from: ["canceled"],
    to: "expired",
    topic: "prepaid_term_ended",
  },
  refund: { from: ["active", "canceled"], to: "refunded", topic: "refunded" },
};

export function buildEvent(
  contract,
  action,
  now,
  termMs,
  { paymentId, quote } = {},
) {
  const outcome = Object.hasOwn(outcomes, action) ? outcomes[action] : null;
  if (!outcome || !outcome.from.includes(contract.status)) {
    throw new Error(`Cannot ${action} a ${contract.status} contract`);
  }
  if (contract.kind === "charge" && !["activate", "refund"].includes(action)) {
    throw new Error(`Cannot ${action} a one-time charge`);
  }
  const next = {
    ...contract,
    ...(quote ?? {}),
    status: outcome.to,
    modifiedAt: now.toISOString(),
    intents: [...contract.intents],
    transactions: [...contract.transactions],
  };
  if (action === "renew" && now < new Date(contract.coverageEnd)) {
    throw new Error(
      "Wait until the current mock term has ended before renewing",
    );
  }
  if (action === "term-end" && now < new Date(contract.coverageEnd)) {
    throw new Error("Wait until the prepaid mock term has ended");
  }
  if (contract.kind === "subscription" && outcome.paid) {
    next.coverageEnd = new Date(now.getTime() + termMs).toISOString();
  }
  if (outcome.paid || action === "pause") {
    next.intents.push({
      id: paymentId,
      status: outcome.paid ? "completed" : "failed",
      updated_at: next.modifiedAt,
    });
  }
  if (outcome.paid) {
    next.transactions.push({
      id: paymentId,
      billing_intent_id: paymentId,
      completed_at: next.modifiedAt,
      amount: next.price,
      amount_refunded: "0.00",
    });
  }
  if (action === "refund" && next.transactions.length > 0) {
    const last = next.transactions.at(-1);
    next.transactions[next.transactions.length - 1] = {
      ...last,
      amount_refunded: last.amount,
    };
  }

  const evidence = {
    id: next.id,
    status: next.status,
    name: next.name,
    price: next.price,
    date_modified: next.modifiedAt,
    billing_intents: next.intents,
    transactions: next.transactions,
    ...(next.coverageEnd ? { next_payment_date: next.coverageEnd } : {}),
    ...(["cancel", "term-end"].includes(action)
      ? { end_date: next.coverageEnd }
      : {}),
  };
  return {
    next,
    topic: `saas_billing_contract.${outcome.topic}`,
    payload: { [contract.kind]: evidence },
  };
}
