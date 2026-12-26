const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");
const express = require("express");
const { extractMonolingualPost, stripLanguageSwitcher } = require("./content-extract");
const adsense = require("./adsense");

admin.initializeApp();
const db = admin.firestore();

// === Published content configuration (makes functions reusable across projects) ===
// Change these values (or load via functions config) when reusing for a future dedicated publishing site.
const PUBLISHED_BASE_URL = "https://gspteck.com";
const PUBLISHED_COLLECTION = "gspteckPages";
const { bumpIndexEpoch } = require("./index-epoch");
const INDEX_EPOCH_KEY = "gspteck";
// The root path for the "landing" of published content on the dedicated site.
const PUBLISHED_LANDING = "/";
// Hosts that may serve the same Firebase Hosting site (custom domain + default web.app).
// Only the apex custom domain is canonical for SEO; others 301 here.
const PUBLISHED_CANONICAL_HOSTS = new Set(["gspteck.com"]);

// Lazily obtain the default storage bucket only when needed (media uploads).
// This avoids errors during plain `require()` / syntax checks outside a real Firebase context.
let _bucket = null;
function getBucket() {
  if (!_bucket) {
    _bucket = admin.storage().bucket();
  }
  return _bucket;
}

// === Secret stored via: firebase functions:secrets:set CONTENTENGINE_SECRET ===
const contentengineSecret = defineSecret("CONTENTENGINE_SECRET");
const stripeSecretKey = defineSecret("STRIPE_SECRET_KEY");
const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const { createWebsiteBillingApp } = require("./website-billing");

// === Agent analytics (Scope Journeys-style AI-agent visit log; see agent-analytics.js) ===
// Server-side only: counts every hit in a daily doc, keeps capped 30-day journeys for bots/agents.
// Hashed IPs only, Admin SDK writes only (Firestore rules stay deny-all). No translation, no HTML changes.
const { withAgentAnalytics } = require("./agent-analytics");
const AGENT_ANALYTICS = {
  getDb: () => db,
  admin,
  getSecret: () => contentengineSecret.value(),
  timeoutMs: 2500,
  sites: [{"site": "gspteck.com", "hosts": ["gspteck.com", "www.gspteck.com", "gspteck-a9e49.web.app", "gspteck-a9e49.firebaseapp.com"]}],
};

// === contentengine contract v3 helpers ===

function getContentEngineHeaders(req) {
  // Header names are case-insensitive via req.get()
  return {
    event: (req.get("X-ContentEngine-Event") || "").trim(),
    timestamp: (req.get("X-ContentEngine-Timestamp") || "").trim(),
    signature: (req.get("X-ContentEngine-Signature") || "").trim(),
  };
}

function isTimestampFresh(tsStr) {
  const ts = parseInt(tsStr, 10);
  if (Number.isNaN(ts)) return false;
  const now = Math.floor(Date.now() / 1000);
  return Math.abs(now - ts) <= 300; // 5 minutes
}

function verifyContentEngineSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader || !rawBody) return false;

  // Accept "sha256=..." (case-insensitive on the prefix)
  const match = signatureHeader.match(/^sha256=([a-f0-9]+)$/i);
  if (!match) return false;

  const providedHex = match[1].toLowerCase();
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(rawBody) // raw bytes exactly as received
    .digest("hex")
    .toLowerCase();

  // Constant-time comparison of the hash bytes (not the strings)
  if (providedHex.length !== expectedHex.length) return false;

  try {
    return crypto.timingSafeEqual(
      Buffer.from(providedHex, "hex"),
      Buffer.from(expectedHex, "hex")
    );
  } catch {
    return false;
  }
}

async function uploadMediaToStorage(filename, base64Data, contentType, postSlug) {
  const b = getBucket();
  const buffer = Buffer.from(base64Data, "base64");
  const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const destPath = `gspteck-media/${postSlug}/${Date.now()}-${safeFilename}`;
  const file = b.file(destPath);

  await file.save(buffer, {
    contentType: contentType || "application/octet-stream",
    resumable: false,
  });

  // Make publicly readable (best effort)
  try {
    await file.makePublic();
  } catch (e) {
    // continue; some environments may use signed URLs instead
  }

  return `https://storage.googleapis.com/${b.name}/${destPath}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Render contentengine related_articles as an internal-link list for crawl discovery.
 * Keep each title/url exactly; never add nofollow.
 */
function buildRelatedArticlesHtml(relatedArticles) {
  if (!Array.isArray(relatedArticles) || relatedArticles.length === 0) {
    return "";
  }

  const items = relatedArticles
    .filter((a) => a && typeof a.title === "string" && typeof a.url === "string" && a.title && a.url)
    .map(
      (a) =>
        `      <li><a href="${escapeHtml(a.url)}">${escapeHtml(a.title)}</a></li>`
    )
    .join("\n");

  if (!items) return "";

  return `
  <aside class="related-articles" aria-labelledby="related-articles-heading">
    <h2 id="related-articles-heading">Related articles</h2>
    <ul>
${items}
    </ul>
  </aside>`;
}

/** Request host without port (prefers X-Forwarded-Host from Firebase Hosting). */
function getRequestHost(req) {
  const forwarded = (req.get("x-forwarded-host") || "").split(",")[0].trim();
  const raw = forwarded || req.get("host") || "";
  return raw.toLowerCase().replace(/:\d+$/, "");
}

function isCanonicalPublishedHost(host) {
  return PUBLISHED_CANONICAL_HOSTS.has(host);
}

/** Absolute canonical URL for a clean path (e.g. "/" or "/my-slug"). */
function publishedCanonicalUrl(cleanPath) {
  const path =
    !cleanPath || cleanPath === "/"
      ? "/"
      : `/${String(cleanPath).replace(/^\/+|\/+$/g, "")}`;
  return path === "/" ? `${PUBLISHED_BASE_URL}/` : `${PUBLISHED_BASE_URL}${path}`;
}

function redirectToPublishedCanonical(res, cleanPath) {
  const location = publishedCanonicalUrl(cleanPath);
  res.set("Cache-Control", "public, max-age=3600");
  res.redirect(301, location);
}

/**
 * Ensure a single <link rel="canonical"> pointing at the preferred URL.
 * Replaces any existing canonical so stored HTML and runtime stay consistent.
 */
function ensureCanonicalLink(html, canonicalHref) {
  if (!html || typeof html !== "string") return html;
  const linkTag = `<link rel="canonical" href="${escapeHtml(canonicalHref)}">`;
  if (/rel\s*=\s*["']canonical["']/i.test(html)) {
    return html.replace(
      /<link\b[^>]*\brel\s*=\s*["']canonical["'][^>]*>/i,
      linkTag
    );
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${linkTag}`);
  }
  return `${linkTag}\n${html}`;
}

/**
 * Remove leftover RichAds pop scripts and richinfo.co tags from stored or
 * assembled post HTML. RichAds has been removed from these sites.
 */
function stripRichAdsFromHtml(html) {
  if (!html || typeof html !== "string") return html;
  return html
    .replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*richads-pu-ob\.js[^"']*["'][^>]*>\s*<\/script>/gi, "")
    .replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*richinfo\.co[^"']*["'][^>]*>\s*<\/script>/gi, "")
    .replace(/<link\b[^>]*\bhref\s*=\s*["'][^"']*richinfo\.co[^"']*["'][^>]*\/?>/gi, "");
}



function buildPublishedHtml(post, relatedArticles) {
  const title = post.title || "Published Page";
  // <title> (and og:title) may use the shorter optional seo_title; the H1 stays post.title.
  const seoTitle = (typeof post.seo_title === "string" && post.seo_title.replace(/\s+/g, " ").trim().length && post.seo_title.length <= 120)
    ? post.seo_title.replace(/\s+/g, " ").trim()
    : title;
  const description = post.meta_description || "";
  const bodyHtml = post.body_html || "";
  const jsonLd = post.json_ld ? JSON.stringify(post.json_ld) : null;
  const relatedHtml = buildRelatedArticlesHtml(relatedArticles);
  const slug = sanitizeSlug(post.slug);
  const canonicalHref = slug
    ? publishedCanonicalUrl(`/${slug}`)
    : `${PUBLISHED_BASE_URL}/`;

  const trimmed = bodyHtml.trim();
  const looksComplete = /^<!doctype|<html/i.test(trimmed);

  if (looksComplete) {
    // Inject ld+json into head if we have it and a head tag exists
    let html = bodyHtml;
    if (seoTitle !== title && /<title[^>]*>[\s\S]*?<\/title>/i.test(html)) {
      html = html.replace(/<title[^>]*>[\s\S]*?<\/title>/i, `<title>${escapeHtml(seoTitle)}</title>`);
    }
    if (jsonLd) {
      const script = `<script type="application/ld+json">${jsonLd}</script>`;
      if (/<head[^>]*>/i.test(html)) {
        html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${script}`);
      } else {
        html = script + "\n" + html;
      }
    }
    // Append Related articles before </body> so internal links are crawlable
    if (relatedHtml) {
      if (/<\/body>/i.test(html)) {
        html = html.replace(/<\/body>/i, `${relatedHtml}\n</body>`);
      } else {
        html = html + relatedHtml;
      }
    }
    return adsense.withAdSenseOnPost(stripRichAdsFromHtml(ensureCanonicalLink(html, canonicalHref)), slug || canonicalHref);
  }

  // Build a clean standalone HTML document
      const ldScript = jsonLd
        ? `<script type="application/ld+json">${jsonLd}</script>`
        : "";

      // Check if bodyHtml already starts with an h1 tag (ignoring leading whitespace)
      const trimmedBody = bodyHtml.trim();
      const bodyHasStartingH1 = /^<h1/i.test(trimmedBody);

      return adsense.withAdSenseOnPost(stripRichAdsFromHtml(`<!DOCTYPE html>
    <html lang="${escapeHtml(post.language || "en")}">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${escapeHtml(seoTitle)}</title>
      ${description ? `<meta name="description" content="${escapeHtml(description)}">` : ""}
      ${ldScript}
      <style>
        :root { color-scheme: light dark; }
        body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.7; max-width: 780px; margin: 40px auto; padding: 0 16px; }
        img, figure, video { max-width: 100%; height: auto; display: block; }
        pre, code { background: #f6f8fa; padding: 2px 6px; border-radius: 4px; }
        h1, h2, h3 { line-height: 1.25; }
        .related-articles { margin-top: 2.5rem; padding-top: 1.5rem; border-top: 1px solid #e5e7eb; }
        .related-articles h2 { font-size: 1.15rem; margin: 0 0 0.75rem; }
        .related-articles ul { margin: 0; padding-left: 1.25rem; }
        .related-articles li { margin: 0.35rem 0; }
      </style>
    </head>
    <body>
      <article>
        ${bodyHasStartingH1 ? "" : `<h1>${escapeHtml(title)}</h1>`}
        ${bodyHtml}
      </article>
      ${relatedHtml}
    </body>
  </html>`), slug || canonicalHref);
}

function sanitizeSlug(raw) {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim().replace(/^\/+|\/+$/g, "").replace(/\.html$/i, "");
  s = s.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (!s || s.length === 0 || s.length > 64) return null;
  // Reserved paths on the dedicated published site (root-level).
  // Keep generic so the same functions can be reused for future projects.
  const reserved = new Set(["api", "assets", "index", "404", "sitemap", "robots"]);
  if (reserved.has(s)) return null;
  return s;
}

function isValidHtml(str) {
  if (!str || typeof str !== "string") return false;
  const t = str.trim();
  if (t.length < 30) return false;
  return /<!doctype|<html|<head|<body/i.test(t);
}

async function savePublishedPage(slug, html, extra = {}) {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const ref = db.collection(PUBLISHED_COLLECTION).doc(slug);
  const existing = await ref.get();
  const doc = {
    slug,
    html,
    updatedAt: now,
  };
  // link_only update (existing page only): the content change is just internal links, so
  // updatedAt (dateModified, sitemap lastmod) is left exactly as stored. Default: updatedAt = now.
  if (extra.linkOnly && existing.exists && existing.get("updatedAt")) delete doc.updatedAt;
  // publishedAt is set on first save only; updates refresh updatedAt alone.
  if (!existing.exists || !existing.get("publishedAt")) doc.publishedAt = now;
  // English-only. merge:true would otherwise keep a legacy translations map.
  doc.translations = admin.firestore.FieldValue.delete();
  if (extra.related_articles) doc.related_articles = extra.related_articles;
  // H1 title for homepage/blog listings (<title> may be a shorter seo_title).
  if (typeof extra.title === "string" && extra.title.trim()) doc.title = extra.title.trim();
  await ref.set(doc, { merge: true });
}

// BlogPosting JSON-LD, robots meta and byline -> author page (see seo-extras.js).
// Author name always comes from the post's own byline; giosaia bylines map to the
// Person page, every other byline to the GSPTeck editorial team (Organization).
const seo = require("./seo-extras");
const notFoundPage = require("./not-found-page");
const AUTHOR_PAGES = {
  giosaia: "https://gspteck.com/author/giosaia",
  editorial: "https://gspteck.com/author/gspteck-editorial",
};
function gspteckAuthorFor(bylineName) {
  return /^giosaia/i.test(String(bylineName || "").trim())
    ? { type: "Person", url: AUTHOR_PAGES.giosaia }
    : { type: "Organization", url: AUTHOR_PAGES.editorial };
}

/** Serve the stored English page. Legacy translation maps are not rendered. */
function renderPublishedPage(page, canonicalHref) {
  if (!page || !page.html) return null;
  const html = seo.enhancePostHtml(stripLanguageSwitcher(page.html), {
    canonical: canonicalHref,
    publishedAt: page.publishedAt,
    updatedAt: page.updatedAt,
    author: gspteckAuthorFor,
    publisher: seo.GSPTECK_PUBLISHER,
  });
  return adsense.withAdSenseOnPost(stripRichAdsFromHtml(ensureCanonicalLink(html, canonicalHref)), page.slug || canonicalHref);
}

async function getPublishedPage(slug) {
  const doc = await db.collection(PUBLISHED_COLLECTION).doc(slug).get();
  if (!doc.exists) return null;
  return doc.data();
}

async function listPublishedSlugs() {
  const snap = await db.collection(PUBLISHED_COLLECTION).select().get();
  return snap.docs.map((d) => d.id);
}

/** @returns {Promise<Array<{ slug: string, lastmod: string }>>} */
async function listPublishedPagesForSitemap() {
  const snap = await db
    .collection(PUBLISHED_COLLECTION)
    .select("updatedAt", "publishedAt")
    .get();
  return snap.docs.map((d) => {
    const data = d.data() || {};
    const ts = data.updatedAt || data.publishedAt;
    let lastmod = null;
    if (ts && typeof ts.toDate === "function") {
      lastmod = ts.toDate().toISOString().split("T")[0];
    }
    // Publish date drives the homepage/blog "latest" lists (same order as the article index).
    const pts = data.publishedAt || data.updatedAt;
    const published = pts && typeof pts.toDate === "function" ? pts.toDate().toISOString().split("T")[0] : null;
    return { slug: d.id, lastmod, published };
  });
}

// === Homepage "Latest articles" + /blog archive (server-rendered, no RichAds) ===
const path = require("path");
const { createSiteIndex, BLOG_PATH } = require("./site-index");
const siteIndex = createSiteIndex({
  db,
  epochKey: INDEX_EPOCH_KEY,
  collection: PUBLISHED_COLLECTION,
  baseUrl: PUBLISHED_BASE_URL,
  siteName: "GSPTeck",
  isPublishableSlug: (slug) => sanitizeSlug(slug) === slug && slug !== "auto-x",
  homeTemplatePath: path.join(__dirname, "templates", "home.html"),
  blog: {
    title: "Flutter + Firebase Guides for Indie Developers | GSPTeck",
    h1: "Flutter and Firebase guides for indie developers",
    description: "Practical Flutter and Firebase guides for solo developers: Google Play testing and releases, Crashlytics, app size, Firestore costs and rules, Cloud Functions secrets, App Check and Remote Config.",
    intro: "Notes and checklists for shipping and running Flutter apps on Firebase as a solo developer. The Google Play guides cover closed testing, staged rollouts, target API deadlines, Data safety forms, lost upload keys and Android vitals. The Firebase guides cover Firestore read costs, security rules and backups, Cloud Functions secrets and budgets, App Check, Remote Config kill switches, FCM tokens and Crashlytics triage. Each one is written for someone without a team, with the steps in the order you would do them.",
    introLinks: [{ phrase: "target API deadlines", url: "https://gspteck.com/flutter-android-16-api-36-upgrade-guide-hub-2026" }],
  },
});

// === HTML sitemap (/sitemap) + footer "Sitemap" link (added at serve time) ===
const htmlSitemap = require("./html-sitemap");
const HTML_SITEMAP_LABELS = {
  "/": "GSPTeck: indie app studio by giosaia (homepage)",
  "/blog": "GSPTeck blog: all articles",
  "/policy": "Privacy Policy",
  "/delete-account": "Delete your GSPTeck account and personal data",
  "/author/giosaia": "giosaia: founder of GSPTeck (author page)",
  "/author/gspteck-editorial": "GSPTeck editorial team (author page)",
  "/small-business-website": "A small business website from GSPTeck",
};
function withSitemapFooterLink(html, kind) {
  if (kind === "home") {
    return htmlSitemap.addSitemapFooterLink(html, {
      baseUrl: PUBLISHED_BASE_URL,
      marker: '<footer id="site-footer">',
      anchor: `<a href="${PUBLISHED_BASE_URL}/blog">Blog</a>`,
      insert: (href) => `\n        <a href="${href}">Sitemap</a>`,
    });
  }
  if (kind === "blog") {
    return htmlSitemap.addSitemapFooterLink(html, { baseUrl: PUBLISHED_BASE_URL, marker: "<footer>" });
  }
  // Posts: small footer before </body> (serve time only; the stored post and its updatedAt are untouched).
  return htmlSitemap.addSitemapFooterLink(html, {
    baseUrl: PUBLISHED_BASE_URL,
    fallback: (href) => `  <footer class="site-links"><p><a href="${PUBLISHED_BASE_URL}/">GSPTeck home</a> &middot; <a href="${PUBLISHED_BASE_URL}${BLOG_PATH}">Blog</a> &middot; <a href="${href}">Sitemap</a></p></footer>`,
  });
}
siteIndex.setPostProcess(withSitemapFooterLink);

/** Branded HTML 404 (rule 77): real 404, noindex, post nav, newest posts from the article index. */
function sendSiteNotFound(res) {
  return notFoundPage.sendBrandedNotFound(
    res,
    { siteName: "GSPTeck", baseUrl: PUBLISHED_BASE_URL, blogPath: BLOG_PATH, blogLabel: "Blog" },
    () => siteIndex.getIndex()
  );
}

// === Shared sitemap helpers (use PUBLISHED_* constants for reuse) ===
// Served live by publishedSitemapXml / publishedRobotsTxt on each request.
// contentengine post.publish | post.update | post.delete write Firestore; the next
// crawl of /sitemap.xml and /robots.txt picks up the new set of slugs automatically.
// IMPORTANT: do not deploy static robots.txt / sitemap.xml on the coindrop
// hosting target — Firebase serves exact static files before rewrites.

function toIsoDate(value) {
  if (!value) return new Date().toISOString().split("T")[0];
  if (typeof value.toDate === "function") {
    return value.toDate().toISOString().split("T")[0];
  }
  if (value instanceof Date) return value.toISOString().split("T")[0];
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  return new Date().toISOString().split("T")[0];
}

// Real last-content-change dates for the homepage, /blog and static pages.
// functions/static-lastmod.json is written at deploy time by scripts/update-static-lastmod.cjs
// (firebase.json functions predeploy) from the git history of each page's own files.
// Sitemap lastmod never uses build or request time.
const STATIC_LASTMOD = (() => {
  try {
    return require("./static-lastmod.json").pages || {};
  } catch (e) {
    console.error("[sitemap] static-lastmod.json missing", e);
    return {};
  }
})();

/** Newest of the given YYYY-MM-DD dates (ignores empty values); null when none. */
function newestIsoDate(...dates) {
  const valid = dates.filter((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d));
  return valid.length ? valid.sort().pop() : null;
}

async function getPublishedSitemapEntries() {
  let pages;
  try {
    pages = await listPublishedPagesForSitemap();
  } catch (e) {
    console.error("[sitemap] failed to list published pages", e);
    pages = [];
  }
  // Stable order helps diffs / Search Console
  pages.sort((a, b) => a.slug.localeCompare(b.slug));
  // Homepage and /blog list the latest posts: newest of the page's own last edit and the newest post publish date.
  const newestPost = newestIsoDate(...pages.map((p) => p.published));
  const entries = [
    {
      loc: `${PUBLISHED_BASE_URL}/`,
      lastmod: newestIsoDate(STATIC_LASTMOD.home, newestPost),
      priority: "0.9",
      changefreq: "monthly",
    },
    {
      loc: `${PUBLISHED_BASE_URL}/policy`,
      lastmod: newestIsoDate(STATIC_LASTMOD.policy),
      priority: "0.5",
      changefreq: "monthly",
    },
    {
      loc: `${PUBLISHED_BASE_URL}/delete-account`,
      lastmod: newestIsoDate(STATIC_LASTMOD["delete-account"]),
      priority: "0.4",
      changefreq: "monthly",
    },
    {
      loc: `${PUBLISHED_BASE_URL}/small-business-website`,
      lastmod: newestIsoDate(STATIC_LASTMOD["small-business-website"]),
      priority: "0.7",
      changefreq: "monthly",
    },
    {
      loc: `${PUBLISHED_BASE_URL}${BLOG_PATH}`,
      lastmod: newestIsoDate(STATIC_LASTMOD.blog, newestPost),
      priority: "0.7",
      changefreq: "daily",
    },
    // Crawlable HTML sitemap (functions/html-sitemap.js); its list changes whenever a post is published.
    {
      loc: `${PUBLISHED_BASE_URL}${htmlSitemap.HTML_SITEMAP_PATH}`,
      lastmod: newestIsoDate(STATIC_LASTMOD.sitemap, newestPost),
      priority: "0.3",
      changefreq: "weekly",
    },
  ];
  // Static author pages (public/author/*.html), linked from post bylines.
  entries.push(
    { loc: AUTHOR_PAGES.giosaia, lastmod: STATIC_LASTMOD["author/giosaia"] || null, priority: "0.5", changefreq: "monthly" },
    { loc: AUTHOR_PAGES.editorial, lastmod: STATIC_LASTMOD["author/gspteck-editorial"] || null, priority: "0.5", changefreq: "monthly" },
  );
  for (const p of pages) {
    entries.push({
      loc: `${PUBLISHED_BASE_URL}/${p.slug}`,
      lastmod: p.lastmod,
      priority: "0.8",
      changefreq: "monthly",
    });
  }
  return entries;
}

function buildSitemapXml(entries) {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];
  for (const u of entries) {
    xml.push("  <url>");
    xml.push(`    <loc>${seo.xmlEscape(u.loc)}</loc>`);
    if (u.lastmod) xml.push(`    <lastmod>${u.lastmod}</lastmod>`);
    xml.push(`    <changefreq>${u.changefreq}</changefreq>`);
    xml.push(`    <priority>${u.priority}</priority>`);
    xml.push("  </url>");
  }
  xml.push("</urlset>");
  return xml.join("\n");
}

// === 1. Webhook: POST /coindrop/api/contentengine-publish (contentengine contract v3) ===
//
// Correct implementation per contentengine webhook spec:
// - Verify X-ContentEngine-Signature (sha256=<hex>) against the **raw body bytes** (constant-time HMAC)
// - Check X-ContentEngine-Timestamp (reject if >5 min old)
// - Branch on X-ContentEngine-Event (or payload.event): ping | media.upload | post.publish | post.update | post.delete
// - v3: honour top-level `test` — full-shaped connection check; reply normally but do not save/publish
// - Always answer with the documented JSON shape within ~30s
//
// We use a tiny dedicated Express app + express.raw() as the very first middleware.
// This is the only reliable way in Cloud Functions to obtain the untouched bytes for the signature.

const contentengineApp = express();

// We must obtain the EXACT bytes contentengine signed with HMAC.
// Strategy (in order):
// 1. Attach a raw stream listener FIRST so we can capture bytes before anyone consumes the request.
// 2. Then register express.raw with a verify() callback (the normal body-parser way).
// 3. In the handler, use a defensive getRawBody + pre-parsed fallback.

function captureRawBodyFirst(req, res, next) {
  // Already captured?
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) return next();
  if (Buffer.isBuffer(req.body)) {
    req.rawBody = req.body;
    return next();
  }

  const chunks = [];
  req.on("data", (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  req.on("end", () => {
    const captured = Buffer.concat(chunks);
    if (!req.rawBody) req.rawBody = captured;
    // Make sure req.body is a Buffer for express.raw if it still runs.
    if (!Buffer.isBuffer(req.body)) req.body = captured;
    next();
  });
  req.on("error", (err) => next(err));
}

// MUST be the absolute first middleware for this app.
contentengineApp.use(captureRawBodyFirst);

// Standard express.raw with verify callback (this is the cleanest path when the stream is still available).
contentengineApp.use(
  express.raw({
    type: "*/*",
    limit: "20mb",
    verify: (req, res, buf) => {
      // This runs with the original bytes if the stream wasn't already drained.
      if (buf && Buffer.isBuffer(buf) && !req.rawBody) {
        req.rawBody = buf;
      }
    },
  })
);

// Use a wildcard so it doesn't matter what path the rewrite delivers to the function
// (some rewrites keep the original path, some mount at root).
contentengineApp.all(/.*/, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const secret = contentengineSecret.value();
  if (!secret) {
    console.error("[contentengine] CONTENTENGINE_SECRET not set");
    res.status(500).json({ error: "Server misconfigured" });
    return;
  }

  // === ROBUST RAW BODY + PAYLOAD ACQUISITION ===
  // Firebase Functions sometimes delivers a pre-parsed object instead of raw bytes.
  // We need:
  //   - raw bytes (or best-effort equivalent) ONLY for HMAC signature verification
  //   - a parsed payload object for the rest of the logic
  //
  // Strategy:
  //   1. Prefer req.rawBody (captured via express.raw verify or early stream listener)
  //   2. Prefer req.body if it is already a Buffer
  //   3. If body is a string, use it
  //   4. If body is already a parsed Object (the case that was 500ing), use it directly
  //      as the payload and stringify it (best effort) for signature verification.
  //   5. Never pass a raw Object to Buffer.from().

  let rawBody = Buffer.alloc(0);
  let payloadFromPreParsed = null;

  const b = req.body;
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) {
    rawBody = req.rawBody;
  } else if (Buffer.isBuffer(b)) {
    rawBody = b;
  } else if (typeof b === "string") {
    rawBody = Buffer.from(b);
  } else if (b && typeof b === "object") {
    // Pre-parsed object case (caused the original Buffer.from(Object) crash)
    console.warn(
      "[contentengine] req.body arrived pre-parsed as Object. Using JSON.stringify for signature bytes " +
        "(may cause signature mismatch if whitespace/key-order differs from what contentengine sent). " +
        "Payload will be taken directly from the parsed object."
    );
    try {
      rawBody = Buffer.from(JSON.stringify(b));
    } catch (e) {
      rawBody = Buffer.alloc(0);
    }
    payloadFromPreParsed = b;
  }

  // If we still have nothing, make sure we have an empty buffer (never undefined)
  if (!Buffer.isBuffer(rawBody)) {
    rawBody = Buffer.alloc(0);
  }

  const headers = getContentEngineHeaders(req);

  // Timestamp freshness check (5 minutes)
  if (!isTimestampFresh(headers.timestamp)) {
    res.status(400).json({ error: "timestamp too old or invalid" });
    return;
  }

  // === SIGNATURE VERIFICATION (must be on raw bytes, constant time) ===
  const sigOk = verifyContentEngineSignature(rawBody, headers.signature, secret);
  if (!sigOk) {
    // Safe diagnostic logging (never log the secret itself)
    console.warn("[contentengine] signature verification FAILED", {
      event: headers.event,
      timestamp: headers.timestamp,
      sigHeader: headers.signature ? headers.signature.substring(0, 20) + "..." : "(missing)",
      rawBodyLength: rawBody.length,
      bodyPrefix: rawBody.length > 0 ? rawBody.toString("utf8").substring(0, 300) : "(empty)",
    });
    res.status(401).json({ error: "bad signature" });
    return;
  }

  console.log("[contentengine] signature OK for event:", headers.event || "(from body)");

  // Signature OK → obtain payload.
  // If we captured a pre-parsed object earlier, use it (avoids double-stringify issues).
  // Otherwise parse from the raw bytes we will have used for the signature.
  let payload;
  if (payloadFromPreParsed && typeof payloadFromPreParsed === "object") {
    payload = payloadFromPreParsed;
  } else {
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (e) {
      res.status(400).json({ error: "invalid json body" });
      return;
    }
  }

  const event = (headers.event || (payload && payload.event) || "").trim();
  // v3: connection-check payloads carry test:true — verify & shape-check normally, never persist.
  const isTest = payload && payload.test === true;

  try {
    if (event === "ping") {
      // Contract v3 (test flag + post.delete)
      res.json({ ok: true, version: 3 });
      return;
    }

    if (event === "media.upload") {
      const postSlugRaw = payload.post_slug || "unknown";
      const postSlug = sanitizeSlug(postSlugRaw) || "unknown";
      const out = [];

      const items = Array.isArray(payload.media) ? payload.media : [];
      for (const m of items) {
        if (!m || !m.filename || !m.data_base64) continue;
        try {
          // test media: still return a real public URL so the follow-up test
          // post.publish can rewrite body_html; the post itself is discarded.
          const url = await uploadMediaToStorage(
            m.filename,
            m.data_base64,
            m.content_type,
            isTest ? `_test/${postSlug}` : postSlug
          );
          out.push({ filename: m.filename, url });
        } catch (uploadErr) {
          console.error("[contentengine] media upload failed for", m.filename, uploadErr);
          // Omit entry → contentengine drops the file (per spec)
        }
      }

      if (isTest) {
        console.log("[contentengine] media.upload test: returned", out.length, "url(s); not linked to a live post");
      }

      res.json({ media: out });
      return;
    }

    if (event === "post.publish" || event === "post.update") {
      const post = payload.post || {};
      const slug = sanitizeSlug(post.slug);

      if (!slug) {
        res.status(400).json({ error: "invalid or missing post.slug" });
        return;
      }

      // English only. Flat title / body_html / meta_description are the source.
      const monoPost = extractMonolingualPost(post);

      // Use the generic published base URL (root-level slug on the dedicated hosting target)
      const publishedUrl = `${PUBLISHED_BASE_URL}/${slug}`;

      // v3 test flag: answer with the published_url we would have used, but do not
      // save, publish, or expose the page (sitemap/robots stay untouched).
      if (isTest) {
        console.log(
          `[contentengine] ${event} test: acknowledging ${slug} -> ${publishedUrl} (not saved)`
        );
        res.json({ published_url: publishedUrl });
        return;
      }

      // related_articles: internal links contentengine expects on the live page for crawl paths
      const fullHtml = buildPublishedHtml(monoPost, payload.related_articles);
      // Optional link_only (post.update only): update the body/links without touching updatedAt.
      const linkOnly = event === "post.update" && (payload.link_only === true || post.link_only === true);
      await savePublishedPage(slug, fullHtml, {
        related_articles: payload.related_articles || [],
        title: monoPost.title,
        linkOnly,
      });
      await bumpIndexEpoch(db, admin, INDEX_EPOCH_KEY);

      // Sitemap + robots are generated on the fly from Firestore by
      // publishedSitemapXml / publishedRobotsTxt — no static file write needed.
      console.log(
        `[contentengine] ${event}: ${slug} -> ${publishedUrl} (sitemap/robots will include via Firestore)`
      );

      res.json({
        published_url: publishedUrl,
        sitemap_url: `${PUBLISHED_BASE_URL}/sitemap.xml`,
        robots_url: `${PUBLISHED_BASE_URL}/robots.txt`,
      });
      return;
    }

    if (event === "post.delete") {
      // test deletes: acknowledge without touching storage
      if (isTest) {
        console.log("[contentengine] post.delete test: acknowledging without delete");
        res.json({ ok: true });
        return;
      }

      const slug = sanitizeSlug(payload.post && payload.post.slug);
      if (slug) {
        try {
          await db.collection(PUBLISHED_COLLECTION).doc(slug).delete();
          await bumpIndexEpoch(db, admin, INDEX_EPOCH_KEY);
          console.log(
            `[contentengine] post.delete: removed ${slug} (dropped from sitemap/robots on next request)`
          );
        } catch (delErr) {
          // Idempotent: still return 200
        }
      }
      res.json({
        ok: true,
        sitemap_url: `${PUBLISHED_BASE_URL}/sitemap.xml`,
        robots_url: `${PUBLISHED_BASE_URL}/robots.txt`,
      });
      return;
    }

    // Forward compatibility: acknowledge unknown events
    res.json({ ok: true });
  } catch (err) {
    console.error("[contentengine] handler error for event", event, err);
    res.status(500).json({ error: "internal error" });
  }
});

// The Cloud Function is the Express app (Firebase will route POSTs here).
exports.contentenginePublish = onRequest(
  {
    region: "us-central1",
    secrets: [contentengineSecret],
    cors: false,
    maxInstances: 10,
  },
  contentengineApp
);

// === 2. Serve published pages dynamically (root-level on dedicated site) ===
// This function is mounted at the coindrop hosting target root.
// Matches: /slug   or   /slug.html   (root-level published content)
// Designed to be reusable for future projects by changing PUBLISHED_* constants.
//
// SEO normalizations (Search Console "doubled" URLs):
//  1. Non-canonical hosts (*.web.app / *.firebaseapp.com) → 301 to PUBLISHED_BASE_URL
//  2. /slug.html → 301 to /slug
//  3. Inject/replace <link rel="canonical"> on every response

exports.servePublishedPage = onRequest(
  {
    region: "us-central1",
    maxInstances: 30,
    secrets: [contentengineSecret],
  },
  seo.withProbeGuard(withAgentAnalytics(async (req, res) => {
    let slug = null;
    let requestedHtmlExt = false;

    const p = req.path || "";
    const host = getRequestHost(req);

    // Landings rendered here: "/" (homepage with latest articles), "/index.html" (301), "/blog".
    if (
      await siteIndex.handleLanding(
        req,
        res,
        (r, target) => redirectToPublishedCanonical(r, target),
        !host || isCanonicalPublishedHost(host)
      )
    ) {
      return;
    }

    // Crawlable HTML sitemap: /sitemap (/sitemap/ and /sitemap.html 301 to it).
    if (htmlSitemap.isHtmlSitemapPath(p)) {
      if ((host && !isCanonicalPublishedHost(host)) || p !== htmlSitemap.HTML_SITEMAP_PATH) {
        redirectToPublishedCanonical(res, htmlSitemap.HTML_SITEMAP_PATH);
        return;
      }
      let index = [];
      let entries = [];
      try {
        [index, entries] = await Promise.all([siteIndex.getIndex(), getPublishedSitemapEntries()]);
      } catch (err) {
        console.error("[servePublishedPage] html sitemap failed", err);
        res.set("Cache-Control", "no-store");
        res.status(503).type("text/plain").send("Sitemap temporarily unavailable");
        return;
      }
      const out = htmlSitemap.renderHtmlSitemap({
        siteName: "GSPTeck", baseUrl: PUBLISHED_BASE_URL, blogPath: BLOG_PATH, entries, index, labels: HTML_SITEMAP_LABELS,
      });
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("Link", `<${out.canonical}>; rel="canonical"`);
      res.status(200).send(adsense.ensureAdSenseAccountMeta(out.html));
      return;
    }

    // Match root-level slug or slug.html  (e.g. /my-post or /my-post.html)
    // IMPORTANT: skip the root "/" itself — hosting will serve index.html for that.
    let m = p.match(/^\/([a-z0-9-]+)(\.html)?$/i);
    if (m && m[1]) {
      slug = sanitizeSlug(m[1]);
      requestedHtmlExt = Boolean(m[2]);
    } else if (req.query && req.query.slug) {
      slug = sanitizeSlug(req.query.slug);
    }

    // Belt-and-suspenders: /auto-x lives at autox.network (Hosting redirects also cover this).
    if (slug === "auto-x" || /^\/auto-x(\/|$|\.html)/i.test(p)) {
      res.set("Cache-Control", "public, max-age=3600");
      res.redirect(301, "https://autox.network/");
      return;
    }

    if (!slug) {
      // Still collapse alternate hosts hitting unknown paths toward the canonical site.
      if (host && !isCanonicalPublishedHost(host)) {
        redirectToPublishedCanonical(res, "/");
        return;
      }
      await sendSiteNotFound(res);
      return;
    }

    const cleanPath = `/${slug}`;

    // Prefer a single host in the index (coindrop.website over coindropapp.web.app).
    if (host && !isCanonicalPublishedHost(host)) {
      redirectToPublishedCanonical(res, cleanPath);
      return;
    }

    // Prefer clean URLs over .html twins (both used to 200 with identical bodies).
    if (requestedHtmlExt) {
      redirectToPublishedCanonical(res, cleanPath);
      return;
    }

    try {
      const page = await getPublishedPage(slug);
      if (!page || !page.html) {
        await sendSiteNotFound(res);
        return;
      }

      const canonicalHref = publishedCanonicalUrl(cleanPath);
      const rendered = renderPublishedPage(page, canonicalHref);
      const html = rendered ? withSitemapFooterLink(rendered, "post") : rendered;
      if (!html) {
        seo.sendCachedNotFound(res, "Page not found");
        return;
      }

      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("Link", `<${canonicalHref}>; rel="canonical"`);
      adsense.setAdSenseCsp(res);
      res.status(200).send(html);
    } catch (err) {
      console.error("[servePublishedPage] error", err);
      res.status(500).send("Error loading page");
    }
  }, AGENT_ANALYTICS))
);

// === 3. Published site robots.txt ===
// Keep this simple: Allow: / already covers every slug. Dynamic per-slug Allow
// lines are unnecessary and the static file in coindrop-public/robots.txt is
// also deployed (Hosting serves exact static files before rewrites).

exports.publishedRobotsTxt = onRequest(
  {
    region: "us-central1",
    maxInstances: 10,
  },
  async (req, res) => {
    const host = getRequestHost(req);
    if (host && !isCanonicalPublishedHost(host)) {
      redirectToPublishedCanonical(res, "/robots.txt");
      return;
    }

    res.set("Content-Type", "text/plain; charset=utf-8");
    // Avoid sticky CDN/browser cache of stale Sitemap lines
    res.set("Cache-Control", "public, max-age=0, must-revalidate");

    const body = [
      "User-agent: *",
      "Allow: /",
      "",
      `Sitemap: ${PUBLISHED_BASE_URL}/sitemap.xml`,
      "",
    ].join("\n");

    res.status(200).send(body);
  }
);

// === 4. Published site sitemap.xml (landing + all published slugs) ===

exports.publishedSitemapXml = onRequest(
  {
    region: "us-central1",
    maxInstances: 10,
  },
  withAgentAnalytics(async (req, res) => {
    const host = getRequestHost(req);
    if (host && !isCanonicalPublishedHost(host)) {
      redirectToPublishedCanonical(res, "/sitemap.xml");
      return;
    }

    res.set("Content-Type", "application/xml; charset=utf-8");
    // Avoid sticky CDN/browser cache of old <loc> hosts after domain changes
    res.set("Cache-Control", "public, max-age=0, must-revalidate");

    const entries = await getPublishedSitemapEntries();
    res.status(200).send(buildSitemapXml(entries));
  }, AGENT_ANALYTICS)
);

// === 5. Small-business website Stripe Checkout, webhook, onboarding, billing portal ===
const websiteBillingApp = createWebsiteBillingApp({
  getDb: () => db,
  getStripeSecret: () => stripeSecretKey.value(),
  getWebhookSecret: () => stripeWebhookSecret.value(),
});

exports.websiteBilling = onRequest(
  {
    region: "us-central1",
    secrets: [stripeSecretKey, stripeWebhookSecret],
    cors: false,
    maxInstances: 10,
  },
  websiteBillingApp
);

// Re-export all bot functions so they are discovered and deployed by Firebase
// (the lib/index.js already defines them as v2 https/onRequest with proper secrets).
