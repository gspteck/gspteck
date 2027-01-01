/**
 * Stripe website billing helpers. Run with `node --test`.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const Stripe = require("stripe");
const {
  YEARLY_PRICE_ID,
  PLANS,
  validatePlan,
  buildCheckoutSessionParams,
  constructWebhookEvent,
  handleStripeEvent,
  validateOnboarding,
  createWebsiteBillingApp,
  isPaidCheckoutSession,
} = require("./website-billing");

function memoryDb() {
  const store = new Map();
  function col(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }
  return {
    _store: store,
    collection(name) {
      const docs = col(name);
      return {
        doc(id) {
          return {
            async get() {
              const data = docs.get(id);
              return {
                exists: Boolean(data),
                id,
                data: () => (data ? { ...data } : undefined),
              };
            },
            async set(data, opts) {
              const prev = docs.get(id) || {};
              docs.set(id, opts && opts.merge ? { ...prev, ...data } : { ...data });
            },
          };
        },
      };
    },
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

async function request(port, { method, path, headers, body }) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

test("validatePlan accepts only one-page and multi-page", () => {
  assert.strictEqual(validatePlan("one-page"), true);
  assert.strictEqual(validatePlan("multi-page"), true);
  assert.strictEqual(validatePlan("ONE-PAGE"), false);
  assert.strictEqual(validatePlan("yearly"), false);
  assert.strictEqual(validatePlan(""), false);
  assert.strictEqual(validatePlan(null), false);
});

test("buildCheckoutSessionParams uses subscription mode and both line items", () => {
  const one = buildCheckoutSessionParams({
    plan: "one-page",
    integrationIdentifier: "gspteck_sbw_checkout_abcdefgh",
  });
  assert.strictEqual(one.mode, "subscription");
  assert.deepStrictEqual(one.line_items, [
    { price: PLANS["one-page"].setupPriceId, quantity: 1 },
    { price: YEARLY_PRICE_ID, quantity: 1 },
  ]);
  assert.strictEqual(
    one.success_url,
    "https://gspteck.com/small-business-website/start?session_id={CHECKOUT_SESSION_ID}"
  );
  assert.strictEqual(one.cancel_url, "https://gspteck.com/small-business-website#pricing");
  assert.deepStrictEqual(one.metadata, { site: "gspteck", plan: "one-page" });
  assert.deepStrictEqual(one.subscription_data.metadata, { site: "gspteck", plan: "one-page" });
  assert.strictEqual(one.payment_method_types, undefined);
  assert.strictEqual(one.automatic_tax, undefined);
  assert.strictEqual(one.customer_email, undefined);

  const multi = buildCheckoutSessionParams({
    plan: "multi-page",
    email: "Owner@Example.com",
    integrationIdentifier: "gspteck_sbw_checkout_ijklmnop",
  });
  assert.deepStrictEqual(multi.line_items[0], {
    price: PLANS["multi-page"].setupPriceId,
    quantity: 1,
  });
  assert.strictEqual(multi.customer_email, "owner@example.com");
  assert.deepStrictEqual(multi.metadata, { site: "gspteck", plan: "multi-page" });
});

test("buildCheckoutSessionParams rejects unknown plans and bad emails", () => {
  assert.throws(() => buildCheckoutSessionParams({ plan: "enterprise" }), /invalid plan/);
  assert.throws(
    () => buildCheckoutSessionParams({ plan: "one-page", email: "not-an-email" }),
    /invalid email/
  );
});

test("isPaidCheckoutSession accepts paid or complete sessions", () => {
  assert.strictEqual(isPaidCheckoutSession({ payment_status: "paid", status: "open" }), true);
  assert.strictEqual(isPaidCheckoutSession({ payment_status: "unpaid", status: "complete" }), true);
  assert.strictEqual(isPaidCheckoutSession({ payment_status: "unpaid", status: "open" }), false);
});

test("webhook signature verification accepts a valid header and rejects a bad one", () => {
  const stripe = new Stripe("sk_test_unit_billing");
  const secret = "whsec_test_secret";
  const payload = JSON.stringify({
    id: "evt_test_1",
    object: "event",
    type: "checkout.session.completed",
    data: { object: { id: "cs_test_123" } },
  });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
  const event = constructWebhookEvent(stripe, Buffer.from(payload), header, secret);
  assert.strictEqual(event.id, "evt_test_1");
  assert.throws(
    () => constructWebhookEvent(stripe, Buffer.from(payload), "t=1,v1=deadbeef", secret),
    /signature/i
  );
});

test("handleStripeEvent persists checkout completion idempotently", async () => {
  const db = memoryDb();
  const event = {
    id: "evt_checkout_1",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_order1",
        payment_status: "paid",
        status: "complete",
        amount_total: 24800,
        currency: "eur",
        customer: "cus_123",
        subscription: "sub_123",
        customer_details: { email: "buyer@example.com" },
        metadata: { site: "gspteck", plan: "one-page" },
      },
    },
  };
  const first = await handleStripeEvent({ db, event, nowIso: "2026-12-26T00:00:00.000Z" });
  assert.strictEqual(first.handled, true);
  assert.strictEqual(first.duplicate, false);
  const stored = (await db.collection("website_orders").doc("cs_test_order1").get()).data();
  assert.strictEqual(stored.plan, "one-page");
  assert.strictEqual(stored.customerEmail, "buyer@example.com");
  assert.strictEqual(stored.amountTotal, 24800);
  assert.strictEqual(stored.paid, true);

  const second = await handleStripeEvent({ db, event, nowIso: "2026-12-26T00:01:00.000Z" });
  assert.strictEqual(second.duplicate, true);
});

test("handleStripeEvent updates subscription and invoice state", async () => {
  const db = memoryDb();
  await handleStripeEvent({
    db,
    nowIso: "2026-12-26T00:00:00.000Z",
    event: {
      id: "evt_checkout_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_order2",
          payment_status: "paid",
          status: "complete",
          amount_total: 44800,
          currency: "eur",
          customer: "cus_999",
          subscription: "sub_999",
          metadata: { site: "gspteck", plan: "multi-page" },
        },
      },
    },
  });

  await handleStripeEvent({
    db,
    nowIso: "2026-12-26T01:00:00.000Z",
    event: {
      id: "evt_sub_upd",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_999",
          customer: "cus_999",
          status: "active",
          cancel_at_period_end: false,
          metadata: { site: "gspteck", plan: "multi-page" },
        },
      },
    },
  });
  await handleStripeEvent({
    db,
    nowIso: "2026-12-26T02:00:00.000Z",
    event: {
      id: "evt_inv_fail",
      type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_1",
          customer: "cus_999",
          subscription: "sub_999",
          amount_paid: 0,
        },
      },
    },
  });
  await handleStripeEvent({
    db,
    nowIso: "2026-12-26T03:00:00.000Z",
    event: {
      id: "evt_sub_del",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_999",
          customer: "cus_999",
          status: "canceled",
          metadata: { site: "gspteck", plan: "multi-page" },
        },
      },
    },
  });

  const stored = (await db.collection("website_orders").doc("cs_test_order2").get()).data();
  assert.strictEqual(stored.lastInvoiceStatus, "payment_failed");
  assert.strictEqual(stored.subscriptionStatus, "canceled");
});

test("validateOnboarding requires kickoff fields and accepts a complete brief", () => {
  const bad = validateOnboarding({ session_id: "nope" });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.errors.length >= 3);

  const good = validateOnboarding({
    session_id: "cs_test_order1",
    businessName: "Bellucci Cafe",
    businessDescription: "Neighborhood cafe serving espresso and pastries.",
    preferredDomain: "https://bellucci.cafe/menu",
    contactEmail: "hello@bellucci.cafe",
    contactPhone: "+39 000",
    contactAddress: "Via Roma 1",
    brandColors: "cream and espresso brown",
    logoUrl: "https://example.com/logo.png",
    referenceSite: "https://example.com",
    notes: "Please include opening hours.",
  });
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.data.preferredDomain, "bellucci.cafe");
  assert.strictEqual(good.data.contactEmail, "hello@bellucci.cafe");
});

test("onboarding completion survives later order updates and is returned to the start page", async () => {
  const db = memoryDb();
  const session = {
    id: "cs_test_order3",
    payment_status: "paid",
    status: "complete",
    amount_total: 24800,
    currency: "eur",
    customer: "cus_onboard",
    subscription: "sub_onboard",
    customer_details: { email: "buyer@example.com" },
    metadata: { site: "gspteck", plan: "one-page" },
  };
  const stripe = {
    checkout: {
      sessions: {
        async retrieve() {
          return session;
        },
      },
    },
    billingPortal: { sessions: { async create() { return { url: "https://billing.stripe.test/session" }; } } },
    webhooks: new Stripe("sk_test_unit_billing").webhooks,
  };
  const app = createWebsiteBillingApp({
    getDb: () => db,
    getStripeSecret: () => "sk_test_unit_billing",
    getWebhookSecret: () => "whsec_test_secret",
    createStripeClient: () => stripe,
  });
  const { server, port } = await listen(app);
  try {
    const submitted = await request(port, {
      method: "POST",
      path: "/api/onboarding",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "cs_test_order3",
        businessName: "Bellucci Cafe",
        businessDescription: "Neighborhood cafe serving espresso and pastries.",
        preferredDomain: "bellucci.cafe",
        contactEmail: "buyer@example.com",
      }),
    });
    assert.strictEqual(submitted.status, 200);
    assert.strictEqual(submitted.json.ok, true);

    await handleStripeEvent({
      db,
      nowIso: "2026-12-26T04:00:00.000Z",
      event: {
        id: "evt_inv_ok",
        type: "invoice.payment_succeeded",
        data: {
          object: {
            id: "in_ok",
            customer: "cus_onboard",
            subscription: "sub_onboard",
            amount_paid: 24800,
          },
        },
      },
    });

    const summary = await request(port, {
      method: "GET",
      path: "/api/checkout-session?session_id=cs_test_order3",
    });
    assert.strictEqual(summary.status, 200);
    assert.strictEqual(summary.json.onboardingCompleted, true);
    assert.strictEqual(summary.json.plan, "one-page");
    assert.strictEqual(summary.json.amountTotal, 24800);

    const again = await request(port, {
      method: "POST",
      path: "/api/onboarding",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "cs_test_order3",
        businessName: "Bellucci Cafe",
        businessDescription: "Neighborhood cafe serving espresso and pastries.",
        preferredDomain: "bellucci.cafe",
        contactEmail: "buyer@example.com",
      }),
    });
    assert.strictEqual(again.status, 200);
    assert.strictEqual(again.json.alreadySubmitted, true);
  } finally {
    server.close();
  }
});

test("HTTP checkout rejects invalid plans and webhook rejects bad signatures", async () => {
  const db = memoryDb();
  const stripe = new Stripe("sk_test_unit_billing");
  const app = createWebsiteBillingApp({
    getDb: () => db,
    getStripeSecret: () => "sk_test_unit_billing",
    getWebhookSecret: () => "whsec_test_secret",
    createStripeClient: () => stripe,
  });
  const { server, port } = await listen(app);
  try {
    const badPlan = await request(port, {
      method: "POST",
      path: "/api/checkout",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "enterprise" }),
    });
    assert.strictEqual(badPlan.status, 400);

    const badSig = await request(port, {
      method: "POST",
      path: "/api/stripe-webhook",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": "t=1,v1=nope",
      },
      body: JSON.stringify({ id: "evt_x" }),
    });
    assert.strictEqual(badSig.status, 400);
    assert.strictEqual(badSig.json.error, "invalid signature");
  } finally {
    server.close();
  }
});

test("checkout keeps every website plan in EUR with Adaptive Pricing disabled", async () => {
  const created = [];
  const app = createWebsiteBillingApp({
    getDb: () => memoryDb(),
    getStripeSecret: () => "sk_test_unit_billing",
    getWebhookSecret: () => "whsec_test_secret",
    createStripeClient: () => ({
      checkout: {
        sessions: {
          async create(params) {
            created.push(params);
            return { id: "cs_test_eur", url: "https://checkout.stripe.com/c/pay/cs_test_eur" };
          },
        },
      },
    }),
  });
  const expectedPrices = {
    "one-page": "price_1UqrIVAIOij7YdjfzunPRIZc",
    "multi-page": "price_1UqrIXAIOij7YdjfPhjRvVYr",
  };
  const { server, port } = await listen(app);
  try {
    for (const plan of Object.keys(expectedPrices)) {
      const res = await request(port, {
        method: "POST",
        path: "/api/checkout",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan, currency: "usd" }),
      });
      assert.strictEqual(res.status, 200);
    }
    assert.strictEqual(created.length, 2);
    Object.keys(expectedPrices).forEach((plan, i) => {
      const params = created[i];
      assert.deepStrictEqual(params.adaptive_pricing, { enabled: false });
      assert.deepStrictEqual(params.line_items, [
        { price: expectedPrices[plan], quantity: 1 },
        { price: "price_1UqrIYAIOij7YdjfHt0X6La5", quantity: 1 },
      ]);
    });
  } finally {
    server.close();
  }
});
