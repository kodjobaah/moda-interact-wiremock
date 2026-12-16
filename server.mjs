import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { createServer } from "node:http";
import { buildEvent } from "./scenarios.mjs";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function checkedUrl(name, localAllowed = false) {
  const url = new URL(required(name));
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    (url.protocol !== "https:" &&
      !(localAllowed && local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${name} must be an HTTPS URL or a local HTTP URL where supported`,
    );
  }
  return url;
}

const publicOrigin = checkedUrl("MOCK_PUBLIC_ORIGIN", true).origin;
const storeOrigin = checkedUrl("MOCK_STORE_ORIGIN").origin;
const webhookUrl = checkedUrl("MOCK_WEBHOOK_URL", true);
const apiKey = required("MOCK_API_KEY");
const apiSecret = required("MOCK_API_SECRET");
const webhookSecret = process.env.MOCK_WEBHOOK_SECRET || apiSecret;
const wiremock = new URL(required("WIREMOCK_ORIGIN"));
const termMs = Number(required("MOCK_TERM_SECONDS")) * 1000;
if (!Number.isSafeInteger(termMs) || termMs <= 0 || termMs > 366 * 86400_000) {
  throw new Error("MOCK_TERM_SECONDS must be between 1 and 31622400");
}

const expectedAuth = Buffer.from(
  `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString("base64")}`,
);
const contracts = new Map();
const checkouts = new Map();
const pendingEvents = new Map();
const lastEvents = new Map();
const busy = new Set();
let nextPaymentId = Date.now() * 1000;

function authorized(request) {
  const provided = Buffer.from(request.headers.authorization ?? "");
  return (
    provided.length === expectedAuth.length &&
    timingSafeEqual(provided, expectedAuth)
  );
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(response, status, content, contentType = "application/json") {
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    // Form POSTs need a real Origin for the checkout's same-origin check.
    // Send only the origin as the referrer, keeping the checkout token private.
    "referrer-policy":
      contentType === "text/html; charset=utf-8" ? "strict-origin" : "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; style-src 'unsafe-inline'",
  });
  response.end(
    contentType === "application/json" ? JSON.stringify(content) : content,
  );
}

async function readQuote(request, kind) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) throw new HttpError(413, "Mock request is too large");
    chunks.push(chunk);
  }
  let quote;
  let returnUrl;
  try {
    quote = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    returnUrl = new URL(quote.return_url);
  } catch {
    throw new HttpError(400, "Expected a JSON quote with a return URL");
  }
  if (
    returnUrl.origin !== storeOrigin ||
    returnUrl.username ||
    returnUrl.password ||
    returnUrl.hash ||
    returnUrl.pathname !== "/wp-admin/admin.php" ||
    returnUrl.searchParams.get("page") !== "wc-admin" ||
    returnUrl.searchParams.get("path") !== "/moda-interact" ||
    returnUrl.searchParams.get("moda_billing_return") !== "1" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(
      returnUrl.searchParams.get("operation") ?? "",
    ) ||
    typeof quote.name !== "string" ||
    !quote.name.trim() ||
    quote.name.length > 255 ||
    typeof quote.price !== "string" ||
    !/^\d{1,9}\.\d{2}$/.test(quote.price) ||
    Number(quote.price) <= 0 ||
    (kind === "subscription" &&
      (quote.billing_period !== "month" || quote.billing_interval !== 1))
  ) {
    throw new HttpError(
      400,
      "Invalid Woo quote or return URL for this test store",
    );
  }
  return quote;
}

async function wiremockRequest(path, options) {
  try {
    return await fetch(new URL(path, wiremock), {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new HttpError(503, "WireMock is unavailable");
  }
}

async function sendWebhook(topic, body) {
  const signature = createHmac("sha256", webhookSecret)
    .update(body)
    .digest("base64");
  let response;
  try {
    response = await fetch(webhookUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        "content-type": "application/json",
        "x-wc-webhook-topic": topic,
        "x-wc-webhook-signature": signature,
      },
      body,
    });
  } catch {
    throw new HttpError(502, "Webhook delivery failed. Retry the same action.");
  }
  if (!response.ok)
    throw new HttpError(502, `Webhook returned HTTP ${response.status}`);
}

async function deliver(id, action, quote, checkoutToken = null) {
  if (busy.has(id)) throw new HttpError(409, "Another action is in progress");
  const contract = contracts.get(id);
  if (!contract) throw new HttpError(404, "Unknown mock contract");
  busy.add(id);
  try {
    if (action === "replay") {
      const previous = lastEvents.get(id);
      if (!previous) throw new HttpError(409, "No accepted event to replay");
      await sendWebhook(previous.topic, previous.body);
      return {
        id,
        state: contract.status,
        topic: previous.topic,
        replay: true,
      };
    }
    let event = pendingEvents.get(id);
    if (
      event &&
      (event.action !== action || event.checkoutToken !== checkoutToken)
    )
      throw new HttpError(409, "Retry the pending mock action first");
    if (!event) {
      let snapshot;
      try {
        snapshot = buildEvent(contract, action, new Date(), termMs, {
          paymentId: ++nextPaymentId,
          quote,
        });
      } catch (error) {
        throw new HttpError(409, error.message);
      }
      event = {
        action,
        checkoutToken,
        next: snapshot.next,
        topic: snapshot.topic,
        body: JSON.stringify(snapshot.payload),
      };
      pendingEvents.set(id, event);
    }
    await sendWebhook(event.topic, event.body);
    contracts.set(id, event.next);
    lastEvents.set(id, event);
    pendingEvents.delete(id);
    return { id, state: event.next.status, topic: event.topic };
  } finally {
    busy.delete(id);
  }
}

const billingRoutes =
  /^\/wp-json\/wccom\/billing\/1\.0\/(subscriptions|charges)(?:\/(d3b00000-[a-f0-9-]{27}))?$/;
const checkoutRoutes = /^\/checkout\/([a-f0-9]{48})(?:\/(approve|decline))?$/;

async function provider(request, response, path, [, resource, contractId]) {
  if (!authorized(request)) throw new HttpError(401, "unauthorized");
  const kind = resource === "charges" ? "charge" : "subscription";
  if (kind === "charge" && contractId)
    throw new HttpError(404, "Unknown Woo endpoint");
  const existing = contractId ? contracts.get(contractId) : null;
  if (contractId && !existing)
    throw new HttpError(404, "Unknown mock contract");
  if (request.method === "DELETE" && kind === "subscription" && existing) {
    if (
      busy.has(contractId) ||
      pendingEvents.has(contractId) ||
      !["active", "paused", "cancel-requested"].includes(existing.status)
    ) {
      throw new HttpError(409, "Subscription cannot be canceled now");
    }
    busy.add(contractId);
    try {
      const result = await wiremockRequest(path, { method: "DELETE" });
      if (result.status !== 204)
        throw new HttpError(502, "WireMock rejected the cancellation fixture");
      contracts.set(contractId, { ...existing, status: "cancel-requested" });
      response.writeHead(204).end();
    } finally {
      busy.delete(contractId);
    }
    void deliver(contractId, "cancel").catch((error) => {
      console.warn("Mock cancellation webhook delivery failed", error.message);
    });
    return;
  }
  if (request.method !== "POST") throw new HttpError(405, "Unsupported method");
  if (
    existing &&
    (existing.kind !== "subscription" || existing.status !== "active")
  ) {
    throw new HttpError(409, "Only an active subscription can switch plan");
  }
  const quote = await readQuote(request, kind);
  const id = contractId ?? `d3b00000-${randomUUID().slice(9)}`;
  const token = randomBytes(24).toString("hex");
  const href = `${publicOrigin}/checkout/${token}`;
  const result = await wiremockRequest(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-demo-contract-id": id,
      "x-demo-confirmation-url": href,
    },
    body: JSON.stringify(quote),
  });
  if (!result.ok)
    throw new HttpError(
      result.status,
      "WireMock rejected the purchase fixture",
    );
  const data = await result.json();
  if (data.id !== id || data.confirmation_url !== href)
    throw new HttpError(502, "Unexpected WireMock purchase response");
  if (!existing) {
    contracts.set(id, {
      id,
      kind,
      name: quote.name,
      price: quote.price,
      status: "pending",
      intents: [],
      transactions: [],
    });
  }
  checkouts.set(token, { id, existing: Boolean(existing), quote, href });
  send(response, result.status, data);
}

function escapeHtml(text) {
  const entities = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return text.replace(/[&<>"']/g, (character) => entities[character]);
}

async function checkout(request, response, [, token, action]) {
  const purchase = checkouts.get(token);
  if (!purchase) throw new HttpError(404, "This demo checkout is unavailable");
  if (request.method === "GET" && !action) {
    send(
      response,
      200,
      `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Moda billing demo</title><style>
body{font:1rem system-ui;margin:4rem auto;max-width:30rem;padding:0 1rem;color:#172920}
form{display:flex;gap:1rem}button{font:inherit;padding:.65rem 1rem;cursor:pointer}
</style><h1>Demo checkout</h1><p>No money will be charged.</p>
<p><strong>${escapeHtml(purchase.quote.name)}</strong> · US$${purchase.quote.price}</p>
<form method="post"><button formaction="/checkout/${token}/approve">Approve test purchase</button>
<button formaction="/checkout/${token}/decline">Decline</button></form></html>`,
      "text/html; charset=utf-8",
    );
    return;
  }
  if (request.method !== "POST" || !action)
    throw new HttpError(405, "Unsupported method");
  if (request.headers.origin !== publicOrigin)
    throw new HttpError(403, "Open the demo checkout to continue");
  if (action === "approve") {
    await deliver(
      purchase.id,
      purchase.existing ? "switch" : "activate",
      {
        name: purchase.quote.name,
        price: purchase.quote.price,
      },
      token,
    );
  } else if (busy.has(purchase.id) || pendingEvents.has(purchase.id)) {
    throw new HttpError(409, "Retry the pending approval first");
  }
  checkouts.delete(token);
  response
    .writeHead(303, {
      location: purchase.quote.return_url,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    })
    .end();
}

function listen(port, handler) {
  createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      await handler(request, response, pathname);
    } catch (error) {
      if (!(error instanceof HttpError))
        console.error("Unexpected simulator error", error.name);
      send(response, error.status ?? 500, {
        code: error.status === 401 ? "unauthorized" : "mock_billing_error",
        message:
          error instanceof HttpError
            ? error.message
            : "Unexpected simulator error",
      });
    }
  }).listen(port, "0.0.0.0");
}

// Tunnel this listener only. WireMock and the local operator routes are separate.
listen(8090, async (request, response, path) => {
  if (path === "/healthz" && request.method === "GET")
    return send(response, 200, { status: "ok" });
  const billingMatch = path.match(billingRoutes);
  if (billingMatch) return provider(request, response, path, billingMatch);
  const checkoutMatch = path.match(checkoutRoutes);
  if (checkoutMatch) return checkout(request, response, checkoutMatch);
  throw new HttpError(404, "Unknown route");
});

listen(8091, async (request, response, path) => {
  if (!authorized(request)) throw new HttpError(401, "unauthorized");
  if (path === "/contracts" && request.method === "GET") {
    return send(
      response,
      200,
      [...contracts.values()].map(
        ({ id, kind, status, name, price, coverageEnd }) => ({
          id,
          kind,
          status,
          name,
          price,
          coverageEnd,
        }),
      ),
    );
  }
  const match =
    /^\/contracts\/(d3b00000-[a-f0-9-]{27})\/(renew|pause|cancel|term-end|refund|replay)$/.exec(
      path,
    );
  if (request.method !== "POST" || !match)
    throw new HttpError(404, "Unknown operator route");
  return send(response, 200, await deliver(match[1], match[2]));
});
