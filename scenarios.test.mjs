import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildEvent } from "./scenarios.mjs";

const start = new Date("2026-12-14T12:00:00Z");
const term = 60_000;
const ended = new Date(start.getTime() + term);
const withinTerm = new Date(start.getTime() + 1_000);

function contract(kind = "subscription") {
  return {
    kind,
    id: "d3b00000-3063-4588-838b-61f4ef108f68",
    name: kind === "subscription" ? "Starter" : "Bronze",
    price: kind === "subscription" ? "35.00" : "19.99",
    status: "pending",
    intents: [],
    transactions: [],
  };
}

test("new subscription and each top-up issue completed transaction evidence for the original quote", () => {
  for (const input of [
    contract(),
    ...["Bronze", "Silver", "Gold"].map((name) => ({
      ...contract("charge"),
      name,
    })),
  ]) {
    const { payload, next, topic } = buildEvent(
      input,
      "activate",
      start,
      term,
      { paymentId: 13 },
    );
    assert.equal(topic, "saas_billing_contract.activated");
    assert.equal(next.status, "active");
    assert.equal(payload[input.kind].id, input.id);
    assert.deepEqual(payload[input.kind].transactions, [
      {
        id: 13,
        billing_intent_id: 13,
        completed_at: start.toISOString(),
        amount: input.price,
        amount_refunded: "0.00",
      },
    ]);
    assert.equal(payload[input.kind].billing_intents[0].status, "completed");
    assert.equal(
      payload[input.kind].next_payment_date,
      input.kind === "subscription" ? ended.toISOString() : undefined,
    );
    assert.deepEqual(input.transactions, []);
  }
});

test("upgrades and downgrades retain contract identity and publish the new quote", () => {
  const active = buildEvent(contract(), "activate", start, term, {
    paymentId: 13,
  }).next;
  const upgraded = buildEvent(active, "switch", withinTerm, term, {
    quote: { name: "Growth", price: "75.00" },
  });
  const downgraded = buildEvent(upgraded.next, "switch", ended, term, {
    quote: { name: "Starter", price: "35.00" },
  });
  assert.equal(upgraded.topic, "saas_billing_contract.updated");
  assert.equal(downgraded.payload.subscription.id, active.id);
  assert.equal(upgraded.payload.subscription.price, "75.00");
  assert.equal(downgraded.payload.subscription.price, "35.00");
  assert.equal(downgraded.payload.subscription.transactions.length, 1);
});

test("pause records failed evidence and renewal at the term boundary uses a new completed intent", () => {
  const active = buildEvent(contract(), "activate", start, term, {
    paymentId: 13,
  }).next;
  assert.throws(
    () => buildEvent(active, "renew", withinTerm, term, { paymentId: 14 }),
    /Wait/,
  );
  const paused = buildEvent(active, "pause", ended, term, { paymentId: 14 });
  assert.equal(paused.topic, "saas_billing_contract.paused");
  assert.equal(
    paused.payload.subscription.billing_intents.at(-1).status,
    "failed",
  );
  const resumed = buildEvent(
    paused.next,
    "renew",
    new Date(ended.getTime() + 1_000),
    term,
    { paymentId: 15 },
  );
  assert.equal(resumed.topic, "saas_billing_contract.renewed");
  assert.equal(
    resumed.payload.subscription.transactions.at(-1).billing_intent_id,
    15,
  );
});

test("cancellation preserves the prepaid end and expiry is rejected before that boundary", () => {
  const active = buildEvent(contract(), "activate", start, term, {
    paymentId: 13,
  }).next;
  const canceled = buildEvent(
    { ...active, status: "cancel-requested" },
    "cancel",
    withinTerm,
    term,
  );
  assert.equal(canceled.topic, "saas_billing_contract.canceled");
  assert.equal(canceled.payload.subscription.end_date, ended.toISOString());
  assert.throws(
    () => buildEvent(canceled.next, "term-end", withinTerm, term),
    /Wait/,
  );
  const expired = buildEvent(canceled.next, "term-end", ended, term);
  assert.equal(expired.topic, "saas_billing_contract.prepaid_term_ended");
  assert.equal(expired.next.status, "expired");
});

test("refund retains the paid transaction and records the refunded amount without changing its input", () => {
  const paid = buildEvent(contract("charge"), "activate", start, term, {
    paymentId: 18,
  }).next;
  const refunded = buildEvent(paid, "refund", withinTerm, term);
  assert.equal(refunded.topic, "saas_billing_contract.refunded");
  assert.equal(
    refunded.payload.charge.transactions[0].amount_refunded,
    paid.price,
  );
  assert.equal(paid.transactions[0].amount_refunded, "0.00");
  assert.throws(
    () => buildEvent(paid, "switch", withinTerm, term),
    /one-time charge/,
  );
});

test("fixture IDs and all three purchase paths match the WireMock mappings", () => {
  const mapping = JSON.parse(
    readFileSync(new URL("./mappings/create-purchase.json", import.meta.url)),
  );
  const cancel = JSON.parse(
    readFileSync(
      new URL("./mappings/cancel-subscription.json", import.meta.url),
    ),
  );
  const { id } = contract();
  assert.match(id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.match(
    id,
    new RegExp(`^${mapping.request.headers["X-Demo-Contract-Id"].matches}$`),
  );
  for (const resource of ["subscriptions", `subscriptions/${id}`, "charges"]) {
    assert.match(
      `/wp-json/wccom/billing/1.0/${resource}`,
      new RegExp(`^${mapping.request.urlPathPattern}$`),
    );
  }
  assert.match(
    `/wp-json/wccom/billing/1.0/subscriptions/${id}`,
    new RegExp(`^${cancel.request.urlPathPattern}$`),
  );
});
