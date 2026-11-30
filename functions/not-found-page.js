/*
 * Branded HTML 404 page (rule 77), shared by the content-engine sites (kept identical across repos).
 * Real 404 status (never 200), noindex, the same site-links nav as posts (home · blog · Sitemap),
 * a one-line "page not found" message and links to the newest published posts from the live
 * article index (Firestore docs with html, newest first; retired/unpublished slugs are already
 * excluded by the index). No AdSense script and no RichAds: this is not a post page.
 * Scanner/probe paths keep the cheap plain-text 404 from seo-extras.withProbeGuard.
 */
const NOT_FOUND_CACHE = "public, max-age=300, s-maxage=300";
const NOT_FOUND_POST_COUNT = 5;

function esc(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * @param {object} o
 * @param {string} o.siteName   e.g. "CoinX"
 * @param {string} o.baseUrl    e.g. "https://coinx.gspteck.com"
 * @param {string} [o.blogPath] default "/blog"
 * @param {string} [o.blogLabel] nav label for the blog link, as on posts ("All articles" or "Blog")
 * @param {Array<{url:string,title:string}>} [o.posts] article index, newest first
 */
function renderNotFoundHtml(o) {
  const base = String(o.baseUrl || "").replace(/\/+$/, "");
  const blogPath = o.blogPath || "/blog";
  const blogLabel = o.blogLabel || "All articles";
  const name = o.siteName || "Home";
  const posts = (o.posts || []).filter((a) => a && a.url && a.title).slice(0, NOT_FOUND_POST_COUNT);
  const siteLinks = `<a href="${esc(base)}/">${esc(name)} home</a> &middot; <a href="${esc(base + blogPath)}">${esc(blogLabel)}</a> &middot; <a href="${esc(base)}/sitemap">Sitemap</a>`;
  const list = posts.length
    ? `    <h2>Newest articles</h2>
    <ul>
${posts.map((a) => `      <li><a href="${esc(a.url)}">${esc(a.title)}</a></li>`).join("\n")}
    </ul>
`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex">
  <title>Page not found | ${esc(name)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.6; max-width: 780px; margin: 40px auto; padding: 0 16px; }
    ul { padding-left: 1.25rem; }
    li { margin: 0.6rem 0; }
  </style>
</head>
<body>
  <nav class="site-links" aria-label="Site links"><p>${siteLinks}</p></nav>
  <main>
    <h1>Page not found</h1>
    <p>We couldn't find this page. Go to the <a href="${esc(base)}/">${esc(name)} homepage</a> or browse <a href="${esc(base + blogPath)}">all articles</a>.</p>
${list}  </main>
  <footer class="site-links"><p>${siteLinks}</p></footer>
</body>
</html>`;
}

/** Send the branded page with a real 404 status. getPosts() may reject; the page still renders. */
async function sendBrandedNotFound(res, opts, getPosts) {
  let posts = [];
  if (typeof getPosts === "function") {
    try {
      posts = (await getPosts()) || [];
    } catch (err) {
      console.error("[notFound] article index failed", err);
      posts = [];
    }
  }
  res.set("Cache-Control", NOT_FOUND_CACHE);
  res.set("X-Robots-Tag", "noindex");
  res.set("Content-Type", "text/html; charset=utf-8");
  res.status(404).send(renderNotFoundHtml({ ...opts, posts }));
}

module.exports = { renderNotFoundHtml, sendBrandedNotFound, NOT_FOUND_POST_COUNT };
