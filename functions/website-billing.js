/*
 * Stripe Checkout + post-payment onboarding for the GSPTeck small-business website service.
 * Pure helpers are exported for unit tests. The Express app is created with injected
 * Stripe/Firestore accessors so tests never need live secrets.
 */
const crypto = require("crypto");
const express = require("express");
const Stripe = require("stripe");

const SITE = "gspteck";
const BASE_URL = "https://gspteck.com";
const YEARLY_PRICE_ID = "price_1UqrIYAIOij7YdjfHt0X6La5";
const PORTAL_CONFIGURATION_ID = "bpc_1UqrIgAIOij7Ydjft5AIqi8L";
const ORDERS_COLLECTION = "website_orders";
const LOOKUPS_COLLECTION = "website_order_lookups";

const PLANS = {
  "one-page": {
    id: "one-page",
    setupPriceId: "price_1UqrIVAIOij7YdjfzunPRIZc",
    setupEuros: 149,
    firstPaymentEuros: 248,
  },
  "multi-page": {
    id: "multi-page",
    setupPriceId: "price_1UqrIXAIOij7YdjfPhjRvVYr",
    setupEuros: 349,
    firstPaymentEuros: 448,
  },
};

const SUCCESS_URL = `${BASE_URL}/small-business-website/start?session_id={CHECKOUT_SESSION_ID}`;
const CANCEL_URL = `${BASE_URL}/small-business-website#pricing`;

const HANDLED_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
]);

const ONBOARDING_LIMITS = {
  businessName: 120,
  businessDescription: 2000,
  preferredDomain: 253,
  contactEmail: 254,
  contactPhone: 40,
  contactAddress: 300,
  brandColors: 200,
  logoUrl: 500,
  referenceSite: 500,
  notes: 4000,
};

function validatePlan(plan) {
  return plan === "one-page" || plan === "multi-page";
}

function normalizeEmail(value) {
  if (value == null) return null;
  const email = String(value).trim();
  if (!email) return null;
  if (email.length > 254) return false;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
  return email.toLowerCase();
}

function randomLetters(length) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i] % 26];
  }
  return out;
}

function buildCheckoutSessionParams({ plan, email, integrationIdentifier } = {}) {
  if (!validatePlan(plan)) {
    const err = new Error("invalid plan");
    err.code = "invalid_plan";
    throw err;
  }
  const normalizedEmail = email == null || email === "" ? null : normalizeEmail(email);
  if (email && !normalizedEmail) {
    const err = new Error("invalid email");
    err.code = "invalid_email";
    throw err;
  }

  const params = {
    mode: "subscription",
    adaptive_pricing: { enabled: false },
    line_items: [
      { price: PLANS[plan].setupPriceId, quantity: 1 },
      { price: YEARLY_PRICE_ID, quantity: 1 },
    ],
    success_url: SUCCESS_URL,
    cancel_url: CANCEL_URL,
    metadata: { site: SITE, plan },
    subscription_data: {
      metadata: { site: SITE, plan },
    },
    integration_identifier:
      integrationIdentifier || `gspteck_sbw_checkout_${randomLetters(8)}`,
  };
  if (normalizedEmail) params.customer_email = normalizedEmail;
  return params;
}

function isPaidCheckoutSession(session) {
  if (!session || typeof session !== "object") return false;
  return session.payment_status === "paid" || session.status === "complete";
}

function sessionPlan(session) {
  const plan = session && session.metadata && session.metadata.plan;
  return validatePlan(plan) ? plan : null;
}

function sessionEmail(session) {
  if (!session) return null;
  const details = session.customer_details || {};
  return details.email || session.customer_email || null;
}

function publicCheckoutSummary(session, order) {
  return {
    plan: sessionPlan(session) || (order && order.plan) || null,
    customerEmail: sessionEmail(session) || (order && order.customerEmail) || null,
    amountTotal: typeof session.amount_total === "number" ? session.amount_total : (order && order.amountTotal) || null,
    currency: session.currency || (order && order.currency) || "eur",
    onboardingCompleted: Boolean(order && order.onboardingCompleted),
  };
}

function clip(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max);
}

function optionalUrl(value, max) {
  const raw = clip(value, max);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeDomain(value) {
  let domain = clip(value, ONBOARDING_LIMITS.preferredDomain).toLowerCase();
  domain = domain.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return domain;
}

function validateOnboarding(body) {
  const errors = [];
  const input = body && typeof body === "object" ? body : {};

  const sessionId = clip(input.session_id || input.sessionId, 200);
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    errors.push("session_id is required");
  }

  const businessName = clip(input.businessName, ONBOARDING_LIMITS.businessName);
  if (businessName.length < 2) errors.push("businessName is required");

  const businessDescription = clip(input.businessDescription, ONBOARDING_LIMITS.businessDescription);
  if (businessDescription.length < 8) errors.push("businessDescription is required");

  const preferredDomain = normalizeDomain(input.preferredDomain);
  if (!preferredDomain || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(preferredDomain)) {
    errors.push("preferredDomain is required");
  }

  const contactEmail = normalizeEmail(input.contactEmail);
  if (!contactEmail) errors.push("contactEmail is required");

  const logoUrl = optionalUrl(input.logoUrl, ONBOARDING_LIMITS.logoUrl);
  if (input.logoUrl && logoUrl == null) errors.push("logoUrl must be an http(s) URL");

  const referenceSite = optionalUrl(input.referenceSite, ONBOARDING_LIMITS.referenceSite);
  if (input.referenceSite && referenceSite == null) errors.push("referenceSite must be an http(s) URL");

  if (errors.length) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    sessionId,
    data: {
      businessName,
      businessDescription,
      preferredDomain,
      contactEmail,
      contactPhone: clip(input.contactPhone, ONBOARDING_LIMITS.contactPhone),
      contactAddress: clip(input.contactAddress, ONBOARDING_LIMITS.contactAddress),
      brandColors: clip(input.brandColors, ONBOARDING_LIMITS.brandColors),
      logoUrl: logoUrl || "",
      referenceSite: referenceSite || "",
      notes: clip(input.notes, ONBOARDING_LIMITS.notes),
    },
  };
}

function constructWebhookEvent(stripe, rawBody, signature, webhookSecret) {
  if (!rawBody || !signature || !webhookSecret) {
    const err = new Error("missing webhook signature inputs");
    err.code = "invalid_signature";
    throw err;
  }
  return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
}

function belongsToSite(metadata) {
  if (!metadata || typeof metadata !== "object") return true;
  if (!metadata.site) return true;
  return metadata.site === SITE;
}

function orderPatchFromSession(session, nowIso) {
  const customerId = typeof session.customer === "string" ? session.customer : (session.customer && session.customer.id) || null;
  const subscriptionId =
    typeof session.subscription === "string"
      ? session.subscription
      : (session.subscription && session.subscription.id) || null;
  return {
    sessionId: session.id,
    site: SITE,
    plan: sessionPlan(session),
    customerEmail: sessionEmail(session),
    customerId,
    subscriptionId,
    amountTotal: typeof session.amount_total === "number" ? session.amount_total : null,
    currency: session.currency || "eur",
    paymentStatus: session.payment_status || null,
    checkoutStatus: session.status || null,
    paid: isPaidCheckoutSession(session),
    updatedAt: nowIso,
  };
}

async function readOrder(db, sessionId) {
  const snap = await db.collection(ORDERS_COLLECTION).doc(sessionId).get();
  return snap.exists ? snap.data() : null;
}

async function writeLookup(db, key, sessionId) {
  if (!key || !sessionId) return;
  await db.collection(LOOKUPS_COLLECTION).doc(key).set({ sessionId }, { merge: true });
}

async function sessionIdFromLookup(db, key) {
  if (!key) return null;
  const snap = await db.collection(LOOKUPS_COLLECTION).doc(key).get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  return data.sessionId || null;
}

async function upsertOrder(db, sessionId, patch, eventId) {
  const ref = db.collection(ORDERS_COLLECTION).doc(sessionId);
  const snap = await ref.get();
  const prev = snap.exists ? snap.data() || {} : {};
  const processed = Array.isArray(prev.processedEventIds) ? prev.processedEventIds : [];
  if (eventId && processed.includes(eventId)) {
    return { duplicate: true, order: prev };
  }
  const next = {
    ...prev,
    ...patch,
    sessionId,
    processedEventIds: eventId ? [...processed, eventId].slice(-40) : processed,
    createdAt: prev.createdAt || patch.updatedAt,
    onboardingCompleted:
      patch.onboardingCompleted != null
        ? Boolean(patch.onboardingCompleted)
        : Boolean(prev.onboardingCompleted),
  };
  await ref.set(next, { merge: true });
  if (next.subscriptionId) await writeLookup(db, `sub_${next.subscriptionId}`, sessionId);
  if (next.customerId) await writeLookup(db, `cus_${next.customerId}`, sessionId);
  return { duplicate: false, order: next };
}

async function resolveSessionIdForSubscription(db, subscription) {
  if (!subscription) return null;
  const subId = typeof subscription === "string" ? subscription : subscription.id;
  const fromLookup = await sessionIdFromLookup(db, `sub_${subId}`);
  if (fromLookup) return fromLookup;
  const customerId =
    typeof subscription === "object"
      ? typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer && subscription.customer.id
      : null;
  return sessionIdFromLookup(db, `cus_${customerId}`);
}

async function handleStripeEvent({ db, event, nowIso }) {
  if (!event || !HANDLED_EVENTS.has(event.type)) {
    return { handled: false, ignored: true };
  }

  const object = event.data && event.data.object ? event.data.object : {};

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    if (!belongsToSite(object.metadata)) return { handled: false, ignored: true };
    if (!object.id) return { handled: false, ignored: true };
    const patch = orderPatchFromSession(object, nowIso);
    const result = await upsertOrder(db, object.id, patch, event.id);
    return { handled: true, duplicate: result.duplicate, sessionId: object.id };
  }

  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    if (!belongsToSite(object.metadata)) return { handled: false, ignored: true };
    const sessionId = await resolveSessionIdForSubscription(db, object);
    if (!sessionId) return { handled: true, missingOrder: true };
    const patch = {
      subscriptionId: object.id,
      customerId: typeof object.customer === "string" ? object.customer : (object.customer && object.customer.id) || null,
      subscriptionStatus: object.status || (event.type === "customer.subscription.deleted" ? "canceled" : null),
      cancelAtPeriodEnd: Boolean(object.cancel_at_period_end),
      updatedAt: nowIso,
    };
    if (object.metadata && validatePlan(object.metadata.plan)) patch.plan = object.metadata.plan;
    const result = await upsertOrder(db, sessionId, patch, event.id);
    return { handled: true, duplicate: result.duplicate, sessionId };
  }

  if (event.type === "invoice.payment_succeeded" || event.type === "invoice.payment_failed") {
    const subscriptionId =
      typeof object.subscription === "string"
        ? object.subscription
        : (object.subscription && object.subscription.id) ||
          (object.parent && object.parent.subscription_details && object.parent.subscription_details.subscription) ||
          null;
    const customerId = typeof object.customer === "string" ? object.customer : (object.customer && object.customer.id) || null;
    let sessionId = subscriptionId ? await sessionIdFromLookup(db, `sub_${subscriptionId}`) : null;
    if (!sessionId && customerId) sessionId = await sessionIdFromLookup(db, `cus_${customerId}`);
    if (!sessionId) return { handled: true, missingOrder: true };
    const patch = {
      lastInvoiceId: object.id || null,
      lastInvoiceStatus: event.type === "invoice.payment_succeeded" ? "paid" : "payment_failed",
      lastInvoiceAmountPaid: typeof object.amount_paid === "number" ? object.amount_paid : null,
      updatedAt: nowIso,
    };
    if (subscriptionId) patch.subscriptionId = subscriptionId;
    if (customerId) patch.customerId = customerId;
    if (event.type === "invoice.payment_succeeded") patch.paid = true;
    const result = await upsertOrder(db, sessionId, patch, event.id);
    return { handled: true, duplicate: result.duplicate, sessionId };
  }

  return { handled: false, ignored: true };
}

async function maybeSendOnboardingNotification(order) {
  try {
    // Optional: only send if the repo already has an email sender module.
    // eslint-disable-next-line global-require, import/no-unresolved
    const sender = require("./email-sender");
    if (sender && typeof sender.sendOnboardingNotification === "function") {
      await sender.sendOnboardingNotification(order);
    }
  } catch (err) {
    if (err && err.code !== "MODULE_NOT_FOUND") {
      console.warn("[website-billing] onboarding notification skipped", err.message);
    }
  }
}

function requestPath(req) {
  const raw = String((req.originalUrl || req.url || req.path || "").split("?")[0]);
  if (!raw) return "/";
  return raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
}

function getRawBody(req) {
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
  return null;
}

function getJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = getRawBody(req);
  if (!raw || !raw.length) return {};
  return JSON.parse(raw.toString("utf8"));
}

function json(res, status, payload) {
  res.set("Cache-Control", "no-store");
  res.status(status).json(payload);
}

function createStripeClient(secretKey) {
  return new Stripe(secretKey);
}

function createWebsiteBillingApp(deps) {
  const app = express();
  app.disable("x-powered-by");

  // Firebase Hosting/Functions usually provides req.rawBody. Capture bytes when a
  // local Express server is used so webhook signatures still verify in tests.
  app.use((req, res, next) => {
    if (req.rawBody || (req.body && (Buffer.isBuffer(req.body) || typeof req.body === "object"))) {
      next();
      return;
    }
    if (req.readableEnded || req.complete) {
      req.rawBody = Buffer.alloc(0);
      next();
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => {
      req.rawBody = Buffer.concat(chunks);
      next();
    });
    req.on("error", next);
  });

  const getDb = deps.getDb;
  const getStripeSecret = deps.getStripeSecret;
  const getWebhookSecret = deps.getWebhookSecret;
  const nowIso = deps.nowIso || (() => new Date().toISOString());
  const notify = deps.notify || maybeSendOnboardingNotification;
  const stripeFactory = deps.createStripeClient || createStripeClient;

  let cachedStripe = null;
  let cachedKey = null;
  function stripe() {
    const key = getStripeSecret();
    if (!key) {
      const err = new Error("Stripe is not configured");
      err.code = "not_configured";
      throw err;
    }
    if (!cachedStripe || cachedKey !== key) {
      cachedStripe = stripeFactory(key);
      cachedKey = key;
    }
    return cachedStripe;
  }

  async function loadPaidSession(sessionId) {
    if (!sessionId || typeof sessionId !== "string" || !sessionId.startsWith("cs_")) {
      const err = new Error("invalid session_id");
      err.code = "invalid_session";
      throw err;
    }
    const session = await stripe().checkout.sessions.retrieve(sessionId);
    if (!isPaidCheckoutSession(session)) {
      const err = new Error("checkout session is not paid");
      err.code = "unpaid";
      throw err;
    }
    if (session.metadata && session.metadata.site && session.metadata.site !== SITE) {
      const err = new Error("checkout session is not paid");
      err.code = "unpaid";
      throw err;
    }
    return session;
  }

  app.use((req, res, next) => {
    Promise.resolve()
      .then(async () => {
        const path = requestPath(req);

        if (path === "/api/stripe-webhook" || path === "/stripe-webhook") {
          if (req.method !== "POST") {
            json(res, 405, { error: "Method not allowed" });
            return;
          }
          const webhookSecret = getWebhookSecret();
          if (!webhookSecret) {
            json(res, 500, { error: "Server misconfigured" });
            return;
          }
          const rawBody = getRawBody(req);
          const signature = req.get("stripe-signature") || req.get("Stripe-Signature");
          let event;
          try {
            event = constructWebhookEvent(stripe(), rawBody, signature, webhookSecret);
          } catch (err) {
            console.warn("[website-billing] webhook signature verification failed");
            json(res, 400, { error: "invalid signature" });
            return;
          }
          try {
            const result = await handleStripeEvent({
              db: getDb(),
              event,
              nowIso: nowIso(),
            });
            json(res, 200, { received: true, handled: Boolean(result.handled) });
          } catch (err) {
            console.error("[website-billing] webhook handler error", err);
            json(res, 500, { error: "internal error" });
          }
          return;
        }

        if (path === "/api/checkout" || path === "/checkout") {
          if (req.method !== "POST") {
            json(res, 405, { error: "Method not allowed" });
            return;
          }
          let body;
          try {
            body = getJsonBody(req);
          } catch {
            json(res, 400, { error: "invalid json body" });
            return;
          }
          if (!validatePlan(body.plan)) {
            json(res, 400, { error: "plan must be one-page or multi-page" });
            return;
          }
          let params;
          try {
            params = buildCheckoutSessionParams({ plan: body.plan, email: body.email });
          } catch (err) {
            json(res, 400, { error: err.code === "invalid_email" ? "invalid email" : "invalid plan" });
            return;
          }
          try {
            const session = await stripe().checkout.sessions.create(params);
            json(res, 200, { url: session.url });
          } catch (err) {
            console.error("[website-billing] checkout session create failed", err.message);
            json(res, 502, { error: "could not start checkout" });
          }
          return;
        }

        if (path === "/api/checkout-session" || path === "/checkout-session") {
          if (req.method !== "GET") {
            json(res, 405, { error: "Method not allowed" });
            return;
          }
          const sessionId = String((req.query && req.query.session_id) || "").trim();
          try {
            const session = await loadPaidSession(sessionId);
            const db = getDb();
            let order = await readOrder(db, session.id);
            if (!order) {
              await upsertOrder(db, session.id, orderPatchFromSession(session, nowIso()), null);
              order = await readOrder(db, session.id);
            }
            json(res, 200, publicCheckoutSummary(session, order));
          } catch (err) {
            if (err.code === "invalid_session" || err.code === "unpaid") {
              json(res, 400, { error: "invalid or unpaid checkout session" });
              return;
            }
            console.error("[website-billing] checkout-session lookup failed", err.message);
            json(res, 502, { error: "could not verify checkout session" });
          }
          return;
        }

        if (path === "/api/onboarding" || path === "/onboarding") {
          if (req.method !== "POST") {
            json(res, 405, { error: "Method not allowed" });
            return;
          }
          let body;
          try {
            body = getJsonBody(req);
          } catch {
            json(res, 400, { error: "invalid json body" });
            return;
          }
          const parsed = validateOnboarding(body);
          if (!parsed.ok) {
            json(res, 400, { error: "invalid onboarding details", details: parsed.errors });
            return;
          }
          try {
            const db = getDb();
            let order = await readOrder(db, parsed.sessionId);
            let session = null;
            if (!order || !order.paid) {
              session = await loadPaidSession(parsed.sessionId);
              await upsertOrder(db, session.id, orderPatchFromSession(session, nowIso()), null);
              order = await readOrder(db, session.id);
            } else {
              try {
                session = await stripe().checkout.sessions.retrieve(parsed.sessionId);
                if (!isPaidCheckoutSession(session)) {
                  json(res, 400, { error: "invalid or unpaid checkout session" });
                  return;
                }
              } catch {
                // Firestore already has a paid order; continue if Stripe is briefly unreachable.
              }
            }
            if (order && order.onboardingCompleted) {
              json(res, 200, { ok: true, alreadySubmitted: true });
              return;
            }
            const submittedAt = nowIso();
            await upsertOrder(
              db,
              parsed.sessionId,
              {
                onboarding: parsed.data,
                onboardingCompleted: true,
                onboardingSubmittedAt: submittedAt,
                customerEmail: (order && order.customerEmail) || parsed.data.contactEmail,
                updatedAt: submittedAt,
              },
              null
            );
            const saved = await readOrder(db, parsed.sessionId);
            try {
              await notify(saved);
            } catch (notifyErr) {
              console.warn("[website-billing] notification failed after persist", notifyErr.message);
            }
            json(res, 200, { ok: true, alreadySubmitted: false });
          } catch (err) {
            if (err.code === "invalid_session" || err.code === "unpaid") {
              json(res, 400, { error: "invalid or unpaid checkout session" });
              return;
            }
            console.error("[website-billing] onboarding failed", err);
            json(res, 500, { error: "could not save onboarding details" });
          }
          return;
        }

        if (path === "/api/billing-portal" || path === "/billing-portal") {
          if (req.method !== "POST") {
            json(res, 405, { error: "Method not allowed" });
            return;
          }
          let body;
          try {
            body = getJsonBody(req);
          } catch {
            json(res, 400, { error: "invalid json body" });
            return;
          }
          const sessionId = clip(body.session_id || body.sessionId, 200);
          try {
            const session = await loadPaidSession(sessionId);
            const customerId =
              typeof session.customer === "string"
                ? session.customer
                : session.customer && session.customer.id;
            if (!customerId) {
              json(res, 400, { error: "checkout session has no customer" });
              return;
            }
            const portal = await stripe().billingPortal.sessions.create({
              customer: customerId,
              configuration: PORTAL_CONFIGURATION_ID,
              return_url: `${BASE_URL}/small-business-website/start?session_id=${encodeURIComponent(session.id)}`,
            });
            json(res, 200, { url: portal.url });
          } catch (err) {
            if (err.code === "invalid_session" || err.code === "unpaid") {
              json(res, 400, { error: "invalid or unpaid checkout session" });
              return;
            }
            console.error("[website-billing] billing portal failed", err.message);
            json(res, 502, { error: "could not open billing portal" });
          }
          return;
        }

        json(res, 404, { error: "not found" });
      })
      .catch(next);
  });

  app.use((err, req, res, _next) => {
    console.error("[website-billing] unhandled error", err);
    json(res, 500, { error: "internal error" });
  });

  return app;
}

module.exports = {
  PLANS,
  YEARLY_PRICE_ID,
  PORTAL_CONFIGURATION_ID,
  SUCCESS_URL,
  CANCEL_URL,
  ORDERS_COLLECTION,
  validatePlan,
  normalizeEmail,
  buildCheckoutSessionParams,
  isPaidCheckoutSession,
  publicCheckoutSummary,
  validateOnboarding,
  constructWebhookEvent,
  handleStripeEvent,
  createWebsiteBillingApp,
  createStripeClient,
};
