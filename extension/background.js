import { DEV_TEST } from "./core/dev.js";
import { extractPrice, fromShopify, isNotFound, isShopify, isUnavailable, priceFromText, shopifyJsonUrl } from "./core/extract.js";
import { describeChange, everyMinutes, failed, isDue, isWatched, newItem, record } from "./core/items.js";
import { answer, suggest } from "./suggest.js";

// The test product exists only in unpacked (development) installs: store
// installs have an update_url. Release packages don't even contain it.
const TEST = "update_url" in chrome.runtime.getManifest() ? null : DEV_TEST;

const load = async () => (await chrome.storage.local.get("items")).items ?? [];
const prefs = async () => (await chrome.storage.local.get("prefs")).prefs ?? {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (message, extra) => Object.assign(new Error(message), extra);

// ---------- scheduling ----------

// The alarm wakes at least hourly and checks what is due, so a long interval
// still holds when the browser was closed in between.
async function schedule() {
  const every = everyMinutes((await prefs()).every);
  await chrome.alarms.create("check", { delayInMinutes: 1, periodInMinutes: Math.min(every, 60) });
  await scheduleTest();
}

// while a test product is in the list: a check every minute
async function scheduleTest() {
  const testing = TEST && (await load()).some((i) => i.url === TEST.url);
  if (!testing) return chrome.alarms.clear("test");
  if (!(await chrome.alarms.get("test"))) await chrome.alarms.create("test", { delayInMinutes: 1, periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(setup);

async function setup() {
  await schedule();
  await Promise.all([allowFraming(), registerScripts()]).catch(() => {}); // see "hidden pages" below
}
chrome.storage.onChanged.addListener((changes) => {
  const every = (c) => JSON.stringify(c?.every ?? null);
  if (changes.prefs && every(changes.prefs.oldValue) !== every(changes.prefs.newValue)) schedule();
  if (changes.items) scheduleTest();
  if (changes.prefs && changes.prefs.oldValue?.dashboard !== changes.prefs.newValue?.dashboard) registerScripts();
});
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === "test") checkAll({ only: (i) => i.url === TEST?.url });
  else checkAll({ dueOnly: true });
});

// ---------- messages ----------

// A product page finished loading on a shop Dip may read: offer to watch it.
// (tab.url is only filled in for sites the extension has access to.)
const ours = new Set(); // tabs opened by renderedHtml
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status !== "complete" || ours.has(tabId) || !/^https?:/.test(tab?.url ?? "")) return;
  suggest(tabId, tab.url).catch(() => {}); // a page we can't script is not an error
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  // the buttons on the suggestion card
  if (message?.type === "suggestion") {
    answer(message).then((id) => id && probe(id));
    return;
  }
  // the price picker (picker.js) on a page with no price Dip could find
  if (message?.type === "picked") {
    picked(message).then(reply, (e) => reply({ error: e.message }));
    return true;
  }
  // the popup just added a product from the open tab
  if (message?.type === "probe") {
    probe(message.id);
    return;
  }
  // the popup's refresh button
  if (message === "check") {
    checkAll().then(() => reply(true));
    return true; // keep the channel open for the async reply
  }
  // the web app, through bridge.js
  if (message?.type === "lookup") {
    // a product this extension watches is read the way it always is
    load()
      .then((items) => items.find((i) => typeof message.url === "string" && isWatched([i], message.url)))
      .then((mine) => lookup(message.url, mine ?? { via: message.via }))
      .then(
      (found) => reply({ found }),
      (e) => reply({ error: e.message, gone: e.gone, unavailable: e.unavailable }),
    );
    return true;
  }
});

chrome.notifications.onClicked.addListener(async (id) => {
  const item = (await load()).find((i) => i.id === id.split("|")[0]);
  if (item) chrome.tabs.create({ url: item.url });
  chrome.notifications.clear(id);
});

// ---------- looking a price up ----------

const GONE = () => fail("Unlisted", { gone: true });
const OUT = () => fail("Unavailable", { unavailable: true });

/**
 * Read a product's price. `item.via` says how: "fetch" (the plain HTML) or
 * "render" (the page after its scripts ran). It is settled when the product
 * is added (see probe), so every check reads the same version of the page
 * the user saw: some shops change the price with scripts after loading.
 */
async function lookup(url, item) {
  if (TEST && url === TEST.url) return TEST.found(item?.history.at(-1)?.p);
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw fail("Only http(s) links are supported");
  if (!(await chrome.permissions.contains({ origins: [`${new URL(url).origin}/*`] }))) {
    throw fail("No access to this shop");
  }
  if (item?.selector) return bySelector(url, item);
  if (item?.via === "shopify") {
    const found = await shopify(url);
    if (found) return { ...found, currency: found.currency ?? item.currency, via: "shopify" };
    // the shop left Shopify or closed its .js: fall back to reading the page
  }
  if (item?.via === "render") return fromTab(url);

  let reason = "No price found";
  try {
    // with cookies, so the shop sees the same visitor it sees in a tab
    const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(20_000) });
    if (res.status === 404 || res.status === 410) throw GONE();
    if (res.ok) {
      const html = await res.text();
      const found = extractPrice(html, res.url || url);
      if (found) return { ...found, via: "fetch" };
      if (isNotFound(html)) throw GONE();
      if (isUnavailable(html)) throw OUT();
    } else {
      reason = `Shop answered ${res.status}`;
    }
  } catch (e) {
    if (e.gone || e.unavailable) throw e;
    if (!/^Shop answered/.test(reason)) reason = "Shop unreachable";
  }
  // a product read from the plain page stays that way: the rendered page may
  // show a different offer, and that would look like a price change
  if (item?.via === "fetch" || item?.via === "shopify") throw fail(reason);
  // Nothing in the plain HTML. Plenty of shops fill prices in with scripts,
  // so let the page actually run.
  return fromTab(url, reason);
}

async function fromTab(url, reason = "No price found") {
  // the hidden frame first; a small window only if the frame can't show it
  let html = await framedHtml(url);
  let found = html && extractPrice(html, url);
  if (!found) {
    html = (await renderedHtml(url).catch(() => "")) || html;
    found = html && extractPrice(html, url);
  }
  if (found) return { ...found, via: "render" };
  if (html && isNotFound(html)) throw GONE();
  if (html && isUnavailable(html)) throw OUT();
  // keep what the plain fetch learned ("Shop answered 503") over a vaguer reason
  throw fail(!html && reason === "No price found" ? "Shop unreachable" : reason);
}

/** Shopify's product JSON, or null when the shop doesn't answer with one. */
async function shopify(url) {
  const json = shopifyJsonUrl(url);
  if (!json) return null;
  try {
    const res = await fetch(json + new URL(url).search, { credentials: "include", signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) throw GONE();
    return res.ok ? fromShopify(await res.json(), url) : null;
  } catch (e) {
    if (e.gone) throw e;
    return null;
  }
}

/** The text of the element the user picked, in the plain or the rendered page. */
async function bySelector(url, item) {
  let html = "";
  if (item.via !== "render") {
    const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (res?.status === 404 || res?.status === 410) throw GONE();
    html = res?.ok ? await res.text() : "";
  } else {
    html = (await framedHtml(url)) || (await renderedHtml(url).catch(() => ""));
  }
  if (!html) throw fail("Shop unreachable");
  const found = priceFromText(await offscreen({ type: "select", html, selector: item.selector }));
  if (found) return { ...found, currency: found.currency ?? item.currency, source: "data", available: isUnavailable(html) ? false : null };
  if (isNotFound(html)) throw GONE();
  if (isUnavailable(html)) throw OUT();
  throw fail("The picked price is gone from the page");
}

/** The user clicked a price on a page (picker.js). Watch it. */
async function picked({ url, selector, text, title, image, html }) {
  const price = priceFromText(text);
  if (!price || typeof selector !== "string") throw fail("That doesn't look like a price");
  if (isWatched(await load(), url)) throw fail("Already watching this");
  const page = (typeof html === "string" && extractPrice(html, url)) || {};
  const item = {
    ...newItem(url, {
      price: price.price,
      currency: price.currency ?? page.currency ?? null,
      title: (typeof title === "string" && title) || page.title || null,
      image: page.image ?? (typeof image === "string" && /^https?:/.test(image) ? image : null),
      icon: page.icon ?? null,
      source: "data",
    }),
    selector,
  };
  await chrome.storage.local.set({ items: [item, ...(await load())] });
  probe(item.id);
  return { ok: true, price: price.price, currency: item.currency };
}

/**
 * Added from an open tab, i.e. from the rendered page. If the plain HTML says
 * the same, checks can use the cheap fetch; otherwise they render the page.
 */
async function probe(id) {
  const item = (await load()).find((i) => i.id === id);
  if (!item || item.via || (TEST && item.url === TEST.url)) return;
  const last = item.history.at(-1).p;
  let patch = { via: "render" };
  try {
    const res = await fetch(item.url, { credentials: "include", signal: AbortSignal.timeout(20_000) });
    const html = res.ok ? await res.text() : "";
    const store = isShopify(html) && !item.selector ? await shopify(item.url).catch(() => null) : null;
    if (item.selector) {
      const text = html && (await offscreen({ type: "select", html, selector: item.selector }));
      if (priceFromText(text)?.price === last) patch = { via: "fetch" };
    } else if (store?.price === last) {
      patch = { via: "shopify" }; // the cheapest and steadiest read there is
    } else if (store && item.source === "guess" && item.history.length === 1) {
      // just added from a price read off the page: the shop's own data wins
      patch = { via: "shopify", source: "data", history: [{ t: item.history[0].t, p: store.price }] };
    } else {
      const found = html && extractPrice(html, res.url || item.url);
      if (found && found.price === last) patch = { via: "fetch" };
    }
  } catch {
    // unreachable without scripts: render it
  }
  await chrome.storage.local.set({ items: (await load()).map((i) => (i.id === id ? { ...i, ...patch } : i)) });
}

// ---------- hidden pages ----------
// Some shops only show a price once the page's scripts ran. Dip loads such a
// page in an invisible frame inside its offscreen document (offscreen.js),
// and only if the shop refuses to be framed, in a small unfocused window.

/** Send something to the offscreen document, creating it first if needed. */
let creating;
async function offscreen(message) {
  if (!(await chrome.offscreen.hasDocument())) {
    creating ??= chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["DOM_PARSER", "IFRAME_SCRIPTING"],
        justification: "Read prices from product pages the user watches",
      })
      .finally(() => (creating = null));
    await creating;
  }
  return chrome.runtime.sendMessage({ target: "offscreen", ...message });
}

const framedHtml = (url) => offscreen({ type: "render", url, settle: RENDER_SETTLE_MS }).catch(() => null);

// Shops forbid other sites to frame them. Those headers are dropped for
// frames that no tab owns (tabId -1): only the offscreen document has them.
async function allowFraming() {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1],
    addRules: [
      {
        id: 1,
        action: {
          type: "modifyHeaders",
          responseHeaders: ["x-frame-options", "content-security-policy", "content-security-policy-report-only"].map(
            (header) => ({ header, operation: "remove" }),
          ),
        },
        condition: { resourceTypes: ["sub_frame"], tabIds: [chrome.tabs.TAB_ID_NONE] },
      },
    ],
  });
}

// frame.js answers the offscreen document from inside the shop's frame;
// bridge.js joins the web app on the dashboard address, if not on localhost
async function registerScripts() {
  const dashboard = (await prefs()).dashboard;
  const origin = dashboard && URL.canParse(dashboard) ? new URL(dashboard).origin : null;
  const scripts = [
    { id: "frame", js: ["frame.js"], matches: ["*://*/*"], allFrames: true, runAt: "document_idle" },
    origin &&
      !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && {
        id: "bridge",
        js: ["bridge.js"],
        matches: [`${origin}/*`],
        runAt: "document_start",
      },
  ].filter(Boolean);
  await chrome.scripting.unregisterContentScripts().catch(() => {});
  await chrome.scripting.registerContentScripts(scripts);
}

// ponytail: the fallback, a real page in a small, muted, unfocused popup
// window tucked into the corner of the current one, for a few seconds.
async function renderedHtml(url) {
  const near = await chrome.windows.getLastFocused().catch(() => null);
  const size = 120; // about the smallest Chrome allows
  const win = await chrome.windows.create({
    url,
    type: "popup",
    focused: false,
    width: size,
    height: size,
    ...(near?.left != null && {
      left: near.left + near.width - size,
      top: near.top + near.height - size,
    }),
  });
  const tab = win.tabs[0];
  ours.add(tab.id);
  chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
  try {
    await new Promise((resolve) => {
      const done = () => {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(timer);
        resolve();
      };
      const onUpdated = (id, info) => id === tab.id && info.status === "complete" && done();
      const timer = setTimeout(done, 25_000);
      chrome.tabs.onUpdated.addListener(onUpdated);
    });
    await sleep(RENDER_SETTLE_MS); // prices often arrive just after load
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => document.documentElement.outerHTML,
    });
    return result;
  } finally {
    ours.delete(tab.id);
    chrome.windows.remove(win.id).catch(() => {});
  }
}
const RENDER_SETTLE_MS = globalThis.DIP_TEST ? 0 : 1500;

// ---------- checking the list ----------

// Checks run one after another: a refresh pressed during the hourly check
// waits its turn instead of being dropped.
let queue = Promise.resolve();
function checkAll(options) {
  const run = queue.then(() => checkNow(options));
  queue = run.catch(() => {});
  return run;
}

// ponytail: one request at a time. Plenty for a personal list; batch per
// host if someone watches hundreds of pages.
async function checkNow({ dueOnly = false, only } = {}) {
  const { every } = await prefs();
  for (const item of await load()) {
    if (only && !only(item)) continue;
    if (dueOnly && !isDue(item, every)) continue;
    const found = await lookup(item.url, item).catch((e) => e);
    // re-read: the popup may have changed the list while we were fetching
    const items = (await load()).map((i) => {
      if (i.id !== item.id) return i;
      if (found instanceof Error) return failed(i, found);
      const { item: next, previous } = record(i, found);
      if (previous != null) notify(next, previous);
      return next;
    });
    await chrome.storage.local.set({ items });
  }
}

function notify(item, previous) {
  const { title, body } = describeChange(item, previous);
  // a fresh id every time: reusing one updates the old notification silently
  chrome.notifications.create(`${item.id}|${Date.now()}`, {
    type: "basic",
    iconUrl: "icons/128.png",
    title,
    message: body,
    priority: 2,
  });
}
