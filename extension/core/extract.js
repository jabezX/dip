// Read a product's price, picture and availability out of raw HTML.
// String-only on purpose: this runs in Node and in an extension service
// worker, and neither has a DOM.

/**
 * @typedef {object} Extracted
 * @property {number} price
 * @property {string | null} currency
 * @property {string | null} title
 * @property {string | null} image      product picture
 * @property {string | null} icon       the shop's icon, as a fallback picture
 * @property {boolean | null} available false when the page says it can't be bought
 * @property {"data" | "guess"} source  "data": the shop's structured data. "guess": read off the page.
 */

/**
 * "1,299.00", "1.299,00", "€ 19,99", 19.99 -> number
 * @param {unknown} v
 * @returns {number | null}
 */
export function parsePrice(v) {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  let s = v.replace(/[^\d.,]/g, "").replace(/^[.,]+|[.,]+$/g, "");
  if (!s) return null;
  const dot = s.lastIndexOf(".");
  const comma = s.lastIndexOf(",");
  if (dot >= 0 && comma >= 0) {
    // both present: whichever comes last is the decimal separator
    const [dec, thou] = dot > comma ? [".", ","] : [",", "."];
    s = s.replaceAll(thou, "").replace(dec, ".");
  } else if (comma >= 0) {
    // "1,299" and "1,299,000" are thousands, "19,99" is a decimal
    s = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replaceAll(",", "") : s.replace(",", ".");
  } else if (s.indexOf(".") !== dot) {
    s = s.replaceAll(".", ""); // "1.299.000"
  }
  // ponytail: a lone "1.299" reads as 1.299 (schema.org says "." is the
  // decimal separator). Shops that ignore the spec need a per-locale hint.
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Does the page declare itself a product? Listing and home pages have prices
 * too, so "found a price" alone doesn't say it's a product page.
 * @param {string} html
 */
export const isProductPage = (html) =>
  /"@type"\s*:\s*(\[[^\]]*)?"Product"|property=["']og:type["'][^>]*content=["'](og:)?product|product:price:amount|itemprop=["']?price["'\s>]/i.test(
    html,
  );

const GONE =
  /out\s*_?of\s*_?stock|sold\s*_?out|discontinued|unavailable|not available|no longer available|cannot be shipped|no featured offers/i;

// A page that says it doesn't exist, even when the shop answers 200.
const NOT_FOUND =
  /page not found|not found|no longer exists|nicht gefunden|introuvable|no encontrad[ao]|non trovat[ao]|niet gevonden|nie znaleziono|não encontrad[ao]|\b404\b.{0,20}\b(error|page)\b|\b(error|page)\b.{0,20}\b404\b/i;

/** @param {string} html */
export function isNotFound(html) {
  const title = decode(html.match(/<title[^>]*>([^<]*)/i)?.[1]) ?? "";
  const h1 = text(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "");
  return NOT_FOUND.test(title) || NOT_FOUND.test(h1);
}

/**
 * Does the page say the product can't be bought right now?
 * @param {string} html
 */
export function isUnavailable(html) {
  // structured data, unless some offer on the page is still in stock
  if (/"availability"\s*:\s*"[^"]*(OutOfStock|SoldOut|Discontinued)/i.test(html)) {
    return !/"availability"\s*:\s*"[^"]*(InStock|LimitedAvailability|PreOrder|OnlineOnly)/i.test(html);
  }
  if (GONE.test(metas(html)["product:availability"] ?? metas(html)["og:availability"] ?? "")) return true;
  // an availability or buy box that says so (Amazon's "Currently unavailable")
  const body = visible(html);
  if (/\bid="outOfStock"/.test(body)) return true;
  for (const m of body.matchAll(/<[a-z0-9]+\b[^>]*\b(?:class|id)\s*=\s*["'][^"']*(?:availability|out-?of-?stock|sold-?out|stock-?status|buybox|buy-box)[^"']*["'][^>]*>/gi)) {
    if (GONE.test(text(body.slice(m.index + m[0].length, m.index + m[0].length + 500)).slice(0, 160))) return true;
  }
  return false;
}

/**
 * @param {string} html
 * @param {string} [url] the page's address: resolves relative picture links and enables shop-specific care
 * @returns {Extracted | null}
 */
export function extractPrice(html, url) {
  const meta = metas(html);
  let name;
  let picture;
  /** @returns {Extracted} */
  const done = (price, currency, source, available = null) => ({
    price,
    // some shops leave the currency out of the offer but name it elsewhere
    currency:
      typeof currency === "string" && currency
        ? currency.toUpperCase()
        : (meta["product:price:currency"] ??
            meta["og:price:currency"] ??
            html.match(/"(?:priceCurrency|currencyUnit|currencyCode)"\s*:\s*"([A-Z]{3})"/)?.[1] ??
            null),
    title: decode(
      typeof name === "string" && name.trim() ? name : (meta["og:title"] ?? html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]),
    ),
    image: findImage(picture, meta, html, url),
    icon: findIcon(html, url),
    available: available ?? (isUnavailable(html) ? false : null),
    source,
  });

  // 1. schema.org JSON-LD
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1]);
      // a Product without offers still knows its name and picture
      const product = findProduct(data, true) ?? findProduct(data, false);
      if (!product) continue;
      name ??= product.name;
      picture ??= product.image;
      if (product.offer) return done(product.offer.price, product.offer.currency, "data", product.offer.available);
    } catch {
      // malformed JSON-LD is common, keep looking
    }
  }

  // 2. Open Graph / microdata with a content attribute
  const price = parsePrice(meta["product:price:amount"] ?? meta["og:price:amount"] ?? meta["price"]);
  if (price != null) {
    return done(price, meta["product:price:currency"] ?? meta["og:price:currency"] ?? meta["pricecurrency"], "data");
  }

  // 3. microdata as text: <span itemprop="price">19.99</span>
  const micro = parsePrice(html.match(/itemprop\s*=\s*["']?(?:price|lowPrice)["']?(?=[\s>])[^>]*>([^<]+)</i)?.[1]);
  if (micro != null) return done(micro, meta["pricecurrency"], "data");

  // nothing below counts on a page that says it doesn't exist (its "price"
  // would be some other product's)
  if (isNotFound(html)) return null;

  // 4. what the shop tells its own analytics: Shopify themes' "twitter:data1",
  // the Meta pixel's ViewContent, Google's view_item and ecommerce.detail.
  // Marked "guess": they describe the product, but nothing promises it.
  const tracked = trackedPrice(html, meta);
  if (tracked) return done(tracked.price, tracked.currency, "guess");

  // 5. no structured data: read the price off the page
  const shown = shownPrice(html, url);
  return shown && done(shown.price, shown.currency, "guess");
}

// ---------- reading a price off the page ----------

const SYMBOLS = {
  "US$": "USD",
  "C$": "CAD",
  "A$": "AUD",
  "R$": "BRL",
  $: "USD",
  "€": "EUR",
  "£": "GBP",
  "¥": "JPY",
  "₹": "INR",
  "₦": "NGN",
  "₩": "KRW",
  "₺": "TRY",
  "₽": "RUB",
  "₪": "ILS",
  "₫": "VND",
  "฿": "THB",
  zł: "PLN",
  Kč: "CZK",
  Ft: "HUF",
  lei: "RON",
  kr: null, // SEK, NOK or DKK
};
// shops also print the code itself: "PLN 793.01"
const CODES =
  "USD EUR GBP JPY CNY INR PLN CHF SEK NOK DKK CZK HUF RON BGN TRY RUB UAH AUD CAD NZD MXN BRL ARS CLP COP PEN ZAR NGN KES EGP MAD AED SAR ILS KRW TWD HKD SGD MYR THB PHP IDR VND PKR BDT";
const CURRENCY = `(?<![A-Za-z])(?:US\\$|C\\$|A\\$|R\\$|[$€£¥₹₦₩₺₽₪₫฿]|zł|Kč|Ft|lei|kr|${CODES.replaceAll(" ", "|")})(?![A-Za-z])`;
const NUMBER = "\\d{1,3}(?:[ .,]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?";
const MONEY = new RegExp(`(${CURRENCY})\\s?(${NUMBER})|(${NUMBER})\\s?(${CURRENCY})`);

// Labelled "price", but not what you pay for the product.
const NOT_THE_PRICE =
  /install|monthly|financ|emi\b|klarna|affirm|afterpay|credit|subscr|old|was|strik|list|original|cross|compare|rrp|msrp|basis|text-price|color-price|saving|save|discount|coupon|badge|ship|deliver|tax|fee|deposit|trade|unit|per-|range|filter|slider|label|total|cart|recommend|related|carousel|sponsor|similar/i;
// A label that names the price you pay.
const THE_PRICE =
  /pricetopay|coreprice|apex|current|sale|final|now|buybox|our-?price|product[-_]?price|price[-_]{1,2}(value|amount|current|final|now|sales?|main)|^price$/i;
// "$33.29/mo", "33,29 € per month", "x 12": a payment plan, not the price.
const PER_PERIOD = /^\s*(\/|per\b|a\b|each\b|every\b|p\.?\s?m\b)?\s*(mo\b|mth|month|wk\b|week|year|yr\b|monthly)|^\s*[x×]\s*\d/i;
const PLAN_BEFORE =
  /(\d+\s*[x×]\s*|payments?\s+of\s*|installments?\s+of\s*|monthly\s*(payment)?:?\s*|deposit:?\s*|save\s*(up to)?\s*|off\s*|shipping:?\s*|delivery:?\s*|was:?\s*|rrp:?\s*|list( price)?:?\s*)$/i;

// Sections that hold other products.
const ASIDE =
  /<[a-z0-9]+\b[^>]*\b(?:class|id|data-testid|data-test|data-component|aria-label)\s*=\s*["']([^"']*(?:recommend|sponsor|similar[-_ ]?(?:items|products)|related[-_ ]?(?:items|products)|also[-_ ]?(?:bought|viewed|like)|you[-_ ]?(?:may|might)[-_ ]?(?:also|like)|upsell|cross-?sell|products?-?carousel)[^"']*)["']/gi;

// ponytail: a guess, used only when a page has no structured data, and
// marked as such ("guess") so a surprising result gets double-checked
// (see record() in items.js). "$" is read as USD.
function shownPrice(html, url) {
  const body = visible(html);
  if (url && /(^|\.)amazon\./.test(new URL(url).hostname)) return amazonPrice(body);
  // The product comes before "you may also like": nothing from the first
  // recommendation or sponsored section on is this product's price.
  const aside = [...body.matchAll(ASIDE)].find((m) => !/image|gallery|media|thumb|photo|zoom|hero/i.test(m[1]));
  const main = aside ? body.slice(0, aside.index) : body;
  const seen = [];
  const labelled =
    /<[a-z0-9]+\b[^>]*\b(?:class|id|data-testid|data-test|data-qa)\s*=\s*["']([^"']*price[^"']*)["'][^>]*>/gi;
  for (const m of main.matchAll(labelled)) {
    const label = m[1];
    if (NOT_THE_PRICE.test(label)) continue;
    const start = m.index + m[0].length;
    const found = money(text(main.slice(start, start + 600)));
    if (!found) continue;
    if (THE_PRICE.test(label)) return found;
    seen.push(found);
  }
  // no element names itself the price: only trust a page that shows one price
  return new Set(seen.map((f) => f.price)).size === 1 ? seen[0] : null;
}

const AMOUNT = String.raw`"?(\d+(?:\.\d+)?)"?`;
const NEAR_CURRENCY = /["']?(?:currency|currencyCode|priceCurrency)["']?\s*:\s*["']([A-Z]{3})["']/;

function trackedPrice(html, meta) {
  if (/price/i.test(meta["twitter:label1"] ?? "")) {
    const found = money(text(meta["twitter:data1"] ?? ""));
    if (found) return found;
  }
  // each pattern finds the event; the amount and currency must follow it closely
  for (const [event, amount] of [
    [/fbq\(\s*["']track["']\s*,\s*["']ViewContent["']/, new RegExp(String.raw`["']?value["']?\s*:\s*` + AMOUNT)],
    [/["']view_item["']/, new RegExp(String.raw`["']?price["']?\s*:\s*` + AMOUNT)],
    [/["']ecommerce["']\s*:\s*\{[^]{0,300}?["']detail["']\s*:/, new RegExp(String.raw`["']?price["']?\s*:\s*` + AMOUNT)],
  ]) {
    const at = html.search(event);
    if (at < 0) continue;
    const near = html.slice(at, at + 1500);
    const price = parsePrice(near.match(amount)?.[1]);
    if (price) return { price, currency: near.match(NEAR_CURRENCY)?.[1] ?? null };
  }
  return null;
}

/**
 * A price in text the user pointed at ("$1,299.00", "19,99 €", "42").
 * @param {string} words
 * @returns {{ price: number, currency: string | null } | null}
 */
export function priceFromText(words) {
  const t = text(String(words ?? "")).trim();
  const found = money(t);
  if (found) return found;
  const bare = t.match(new RegExp(`^(?:${NUMBER})$`))?.[0];
  const price = parsePrice(bare);
  return price ? { price, currency: null } : null;
}

// ---------- Shopify ----------

// Millions of shops run on Shopify, and every one answers /products/<handle>.js
// with the product as JSON, prices in cents: no HTML to read at all.

/** @param {string} html */
export const isShopify = (html) => /cdn\.shopify\.com|Shopify\.shop\s*=|shopify-features/i.test(html);

/** The product's .js address, or null if the link isn't a Shopify product. @param {string} url */
export function shopifyJsonUrl(url) {
  const u = new URL(url);
  const handle = u.pathname.match(/\/products\/([^/]+?)\/?$/)?.[1];
  return handle ? `${u.origin}${u.pathname.replace(/\/?$/, "").replace(/\.(js|json)$/, "")}.js` : null;
}

/**
 * Read a product .js answer. The variant in the link (?variant=…) wins, then
 * the first one in stock, then the first.
 * @param {any} product
 * @param {string} url
 * @returns {Extracted | null}
 */
export function fromShopify(product, url) {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  const wanted = new URL(url).searchParams.get("variant");
  const v =
    variants.find((x) => String(x.id) === wanted) ?? variants.find((x) => x.available) ?? variants[0];
  if (!v || !Number.isFinite(v.price)) return null;
  return {
    price: v.price / 100,
    currency: null, // .js leaves it out; the product keeps the one it was added with
    title: decode(product.title),
    image: resolve(v.featured_image?.src ?? product.featured_image, url),
    icon: null,
    available: product.available === false || v.available === false ? false : null,
    source: "data",
  };
}

/** The amount at the start of `words`, unless it's a payment plan. */
function money(words) {
  const m = words.match(MONEY);
  if (!m || m.index > 24) return null; // the number has to belong to this element
  if (PER_PERIOD.test(words.slice(m.index + m[0].length, m.index + m[0].length + 20))) return null;
  if (PLAN_BEFORE.test(words.slice(0, m.index))) return null;
  const price = parsePrice(m[2] ?? m[3]);
  return price == null ? null : { price, currency: currencyCode(m[1] ?? m[4]) };
}

// Amazon reuses its price classes everywhere: sponsored cards, other sellers,
// shipping tables, payment plans. Only the main price boxes count.
const AMAZON_BOXES = [
  "corePriceDisplay_desktop_feature_div",
  "corePrice_desktop",
  "corePrice_feature_div",
  "corePriceDisplay_mobile_feature_div",
  "apex_desktop",
  "apex_offerDisplay_desktop",
  "price_inside_buybox",
  "newBuyBoxPrice",
  "priceblock_dealprice",
  "priceblock_ourprice",
];

function amazonPrice(body) {
  for (const id of AMAZON_BOXES) {
    const at = body.indexOf(`id="${id}"`);
    if (at < 0) continue;
    const box = element(body, at);
    // the price you pay, not a crossed-out "List Price" (a-text-price)
    for (const m of box.matchAll(/<span\b[^>]*class="(a-price\b[^"]*)"[^>]*>\s*<span\b[^>]*class="a-offscreen"[^>]*>([^<]+)</g)) {
      if (/a-text-price/.test(m[1])) continue;
      const found = money(text(m[2]));
      if (found) return found;
    }
    // the older layouts hold the bare amount
    if (/^(price_inside_buybox|newBuyBoxPrice|priceblock_)/.test(id)) {
      const found = money(text(box.replace(/^<[^>]*>/, "")));
      if (found) return found;
    }
  }
  return null;
}

/** The whole element whose opening tag contains position `at`. */
function element(html, at) {
  const start = html.lastIndexOf("<", at);
  const name = html.slice(start + 1).match(/^[a-z0-9]+/i)?.[0];
  if (!name) return "";
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
  tags.lastIndex = start;
  let depth = 0;
  for (let m; (m = tags.exec(html)); ) {
    if (m[1]) depth--;
    else if (!m[0].endsWith("/>")) depth++;
    if (depth === 0) return html.slice(start, m.index + m[0].length);
  }
  return html.slice(start);
}

const currencyCode = (token) => (token in SYMBOLS ? SYMBOLS[token] : token);

const visible = (html) => html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, "");
// "349 .99", "352 . 45": shops print the cents in their own element
const text = (html) =>
  (decode(html.replace(/<[^>]*>/g, " ")) ?? "").replace(/(\d)\s+([.,])\s*(\d{2})(?!\d)/g, "$1$2$3");

// ---------- pictures ----------

function resolve(link, base) {
  if (typeof link !== "string" || !link.trim()) return null;
  try {
    const u = new URL(decode(link), base);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null; // relative link and no base to resolve it against
  }
}

function findImage(picture, meta, html, url) {
  // schema.org image: a URL, a list of them, or an ImageObject
  const first = Array.isArray(picture) ? picture[0] : picture;
  const candidates = [
    first && typeof first === "object" ? (first.url ?? first.contentUrl) : first,
    meta["og:image:secure_url"],
    meta["og:image"],
    meta["twitter:image"],
    meta["twitter:image:src"],
    meta["image"],
    attrs(html.match(/<link\b[^>]*rel=["']image_src["'][^>]*>/i)?.[0]).href,
  ];
  // no metadata: the main product photo, by its usual names
  const tag = html.match(
    /<img\b[^>]*\b(?:id|class|data-testid)=["'][^"']*(?:landingImage|product[-_]?image|main[-_]?image|primary[-_]?image|hero[-_]?image|gallery[-_]?image|zoom)[^"']*["'][^>]*>/i,
  )?.[0];
  const img = attrs(tag);
  candidates.push(img["data-old-hires"], img.src, img["data-src"]);
  for (const c of candidates) {
    const link = resolve(c, url);
    if (link && !link.startsWith("data:")) return link;
  }
  return null;
}

function findIcon(html, url) {
  const links = [...html.matchAll(/<link\b[^>]*rel=["'][^"']*icon[^"']*["'][^>]*>/gi)].map(([tag]) => attrs(tag));
  // apple-touch-icon is the big one
  const best = links.find((a) => /apple-touch/i.test(a.rel)) ?? links[0];
  return resolve(best?.href, url) ?? (url ? resolve("/favicon.ico", url) : null);
}

// ---------- structured data ----------

function findProduct(node, needOffer) {
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = findProduct(n, needOffer);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  if ([node["@type"]].flat().includes("Product")) {
    const offer = findOffer(node.offers);
    if (offer || !needOffer) return { name: node.name, image: node.image, offer };
  }
  return findProduct(Object.values(node), needOffer); // @graph, mainEntity, hasVariant, ...
}

function findOffer(node) {
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = findOffer(n);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  // a payment plan ("24 × 33.29 per month") is not the price
  if (isPlan(node) || [node.priceSpecification].flat().some(isPlan)) return null;
  const price = parsePrice(node.price ?? node.lowPrice);
  if (price != null) {
    const stock = typeof node.availability === "string" ? node.availability : "";
    return { price, currency: node.priceCurrency, available: stock ? !GONE.test(stock) : null };
  }
  const inner = findOffer(node.priceSpecification) ?? findOffer(node.offers);
  return inner && { ...inner, currency: inner.currency ?? node.priceCurrency };
}

/** schema.org's ways of saying "per month": billing fields, MON units, plan names */
function isPlan(node) {
  if (!node || typeof node !== "object") return false;
  if (node.billingDuration != null || node.billingIncrement != null) return true;
  const words = `${node.name ?? ""} ${node.description ?? ""} ${node.unitText ?? ""} ${node.unitCode ?? ""} ${node.referenceQuantity?.unitCode ?? ""}`;
  return /month|\bMON\b|\bANN\b|install|subscri|financ|per\s+(week|year)/i.test(words);
}

function attrs(tag) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const m of (tag ?? "").matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
  }
  return out;
}

/** Every tag with a content attribute, keyed by its property/name/itemprop. */
function metas(html) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [tag] of html.matchAll(/<[a-z][^>]*\scontent\s*=[^>]*>/gi)) {
    const a = attrs(tag);
    for (const key of [a.property, a.name, a.itemprop]) {
      if (key && a.content) out[key.toLowerCase()] ??= a.content;
    }
  }
  return out;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", euro: "€", pound: "£", yen: "¥" };

function decode(s) {
  if (typeof s !== "string" || !s.trim()) return null;
  return s
    .replace(/&(#x?[\da-f]+|\w+);/gi, (all, e) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/\s+/g, " ")
    .trim();
}
