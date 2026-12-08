import { DEV_TEST } from "./core/dev.js";
import { extractPrice, isNotFound, isUnavailable } from "./core/extract.js";
import {
  ago,
  change,
  DEFAULT_EVERY,
  fairPrice,
  formatPrice,
  isWatched,
  listNames,
  newItem,
  organize,
  status,
  UNITS,
} from "./core/items.js";

// development installs only (see background.js)
const TEST = "update_url" in chrome.runtime.getManifest() ? null : DEV_TEST;
const ANY_SHOP = { origins: ["*://*/*"] };
const DASHBOARD = "http://localhost:3000";

const $ = (id) => document.getElementById(id);
const get = async (key, fallback) => (await chrome.storage.local.get(key))[key] ?? fallback;
const load = () => get("items", []);
const save = (items) => chrome.storage.local.set({ items });
const getPrefs = () => get("prefs", {});
const setPrefs = async (patch) => chrome.storage.local.set({ prefs: { ...(await getPrefs()), ...patch } });
const host = (url) => new URL(url).hostname.replace(/^www\./, "");
const when = (t) =>
  new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// ---------- building blocks ----------

/** Tiny createElement helper. Text only: titles come from web pages. */
function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false && c !== ""));
  return node;
}

const PATHS = {
  refresh: "M21 12a9 9 0 1 1-2.64-6.36M21 4v6h-6",
  sliders: "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M7 10v4M15 16v4",
  plus: "M12 5v14M5 12h14",
  close: "M18 6 6 18M6 6l12 12",
  dots: "M12 12h.01M19 12h.01M5 12h.01",
  open: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  trash: "M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
  check: "M20 6 9 17l-5-5",
  alert: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
  search: "M21 21l-4.3-4.3M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14z",
  grid: "M4 4h6v7H4zM14 4h6v4h-6zM14 12h6v8h-6zM4 15h6v5H4z",
  target: "M12 2v4M12 18v4M2 12h4M18 12h4M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  scale: "M12 3v18M7 21h10M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2M2 16l3-8 3 8c-.9.6-1.9 1-3 1s-2.1-.4-3-1zM16 16l3-8 3 8c-.9.6-1.9 1-3 1s-2.1-.4-3-1z",
};

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

/** Product photo, else the shop's icon, else its favicon, else a letter. */
// which picture worked for each product, so a re-render doesn't fetch them again
const pictures = new Map();

function thumb(item, className = "thumb") {
  const letter = () => el("span", { className: `${className} letter` }, host(item.url)[0]?.toUpperCase() ?? "");
  const sources = [...new Set([item.image, item.icon, `${new URL(item.url).origin}/favicon.ico`].filter(Boolean))];
  const key = `${item.id} ${sources.join(" ")}`;
  const known = pictures.get(key);
  if (known === null) return letter();
  const img = el("img", { className, alt: "", referrerPolicy: "no-referrer" });
  const show = (src) => {
    img.classList.toggle("logo", src !== item.image); // icons get padding
    img.src = src;
  };
  if (known) {
    show(known);
    return img;
  }
  let i = 0;
  const next = () => {
    if (i >= sources.length) {
      pictures.set(key, null);
      return img.replaceWith(letter());
    }
    show(sources[i++]);
  };
  img.onerror = next;
  // a 1×1 or broken icon counts as missing
  img.onload = () => (img.naturalWidth < 8 ? next() : pictures.set(key, img.src));
  next();
  return img;
}

const STATUS = { unlisted: ["Unlisted", "bad"], out: ["Unavailable", "warn"], error: ["Check failed", "bad"] };

function badge(item) {
  const st = status(item);
  if (st !== "ok") return el("span", { className: `chip ${STATUS[st][1]}`, title: item.error ?? "" }, STATUS[st][0]);
  const pct = change(item.history);
  if (pct == null) return null;
  return el("span", { className: `chip ${pct < 0 ? "good" : "bad"}` }, `${pct < 0 ? "↓" : "↑"} ${Math.abs(pct).toFixed(1)}%`);
}

// ---------- toast ----------

let toastTimer;
/** `action`: an optional button, e.g. { label: "Undo", run() {} } */
function toast(text, kind = "ok", action) {
  const t = $("toast");
  t.className = `toast ${kind}`;
  let button = null;
  if (action) {
    button = el("button", { className: "toast-action" }, action.label);
    button.onclick = () => {
      t.hidden = true;
      action.run();
    };
  }
  t.replaceChildren(icon(kind === "ok" ? "check" : "alert"), el("span", {}, text), button);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 7000 : 3500);
}

/** Remove a product, with a way back. */
async function removeItem(id) {
  const items = await load();
  const at = items.findIndex((i) => i.id === id);
  if (at < 0) return;
  const [gone] = items.splice(at, 1);
  await save(items);
  toast(`Removed ${gone.title.length > 28 ? `${gone.title.slice(0, 27)}…` : gone.title}`, "ok", {
    label: "Undo",
    async run() {
      const now = await load();
      if (!now.some((i) => i.id === gone.id)) await save(now.toSpliced(Math.min(at, now.length), 0, gone));
    },
  });
}

// ---------- the list ----------

function row(item) {
  const st = status(item);
  const link = el(
    "a",
    { className: "row", href: item.url, target: "_blank", rel: "noreferrer", title: item.title },
    thumb(item),
    el(
      "span",
      { className: "what" },
      el("span", { className: "name" }, item.title),
      el("span", { className: "shop" }, host(item.url), item.list ? el("span", { className: "tag" }, item.list) : null),
      el("span", { className: "when" }, ago(item.checkedAt)),
    ),
    el(
      "span",
      { className: "money" },
      el("span", { className: st === "ok" || st === "error" ? "price" : "price dim" }, formatPrice(item.history.at(-1).p, item.currency)),
      badge(item),
    ),
  );
  const remove = el("button", { className: "row-btn drop", title: "Stop watching", ariaLabel: `Stop watching ${item.title}` }, icon("trash"));
  remove.onclick = () => removeItem(item.id);
  const more = el("button", { className: "row-btn", title: "Details", ariaLabel: `Details: ${item.title}` }, icon("dots"));
  more.onclick = () => openDetails(item.id);
  return el("li", {}, link, el("span", { className: "row-actions" }, remove, more));
}

async function render() {
  const [items, view] = await Promise.all([load(), get("view", {})]);
  const options = [
    ["all", "All"],
    ["drops", "Drops"],
    ["out", "Unavailable"],
    ...listNames(items).map((n) => [`list:${n}`, n]),
  ];
  $("show").replaceChildren(...options.map(([value, label]) => el("option", { value }, label)));
  $("show").value = options.some(([v]) => v === view.show) ? view.show : "all";
  $("sort").value = view.sort ?? "added";
  if (document.activeElement !== $("q")) $("q").value = view.q ?? "";

  const shown = organize(items, { q: $("q").value, sort: $("sort").value, show: $("show").value });
  $("list").replaceChildren(...shown.map(row));
  $("tools").hidden = items.length < 2;
  $("empty").hidden = items.length > 0;
  $("none").hidden = !items.length || shown.length > 0;

  // keep an open details sheet in step, unless the user is typing in it
  if (openId && !$("modal").contains(document.activeElement?.closest("input, select") ?? null)) openDetails(openId);
}

const saveView = () =>
  chrome.storage.local.set({ view: { q: $("q").value, sort: $("sort").value, show: $("show").value } });
$("q").oninput = saveView;
$("sort").onchange = saveView;
$("show").onchange = saveView;
chrome.storage.onChanged.addListener(render);

// ---------- modal ----------

let openId = null;

function modal(...children) {
  const close = el("button", { className: "icon close", ariaLabel: "Close" }, icon("close"));
  close.onclick = closeModal;
  $("modal").firstElementChild.replaceChildren(close, ...children.filter(Boolean));
  if ($("modal").hidden) {
    $("modal").hidden = false;
    document.body.classList.add("modal-open");
    close.focus();
  }
}

function closeModal() {
  openId = null;
  $("modal").hidden = true;
  document.body.classList.remove("modal-open");
}

$("modal").onclick = (e) => e.target === $("modal") && closeModal();
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("modal").hidden) {
    e.preventDefault();
    closeModal();
  }
});

function chart(history) {
  const w = 300;
  const h = 64;
  const prices = history.map((pt) => pt.p);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const y = (p) => (max === min ? h / 2 : 6 + (h - 12) * (1 - (p - min) / (max - min))).toFixed(1);
  const step = w / prices.length;
  const line = `M0,${y(prices[0])}${prices
    .slice(1)
    .map((p, i) => ` H${((i + 1) * step).toFixed(1)} V${y(p)}`)
    .join("")} H${w}`;
  const trend = prices.at(-1) < prices[0] ? "good" : prices.at(-1) > prices[0] ? "bad" : "";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", `chart ${trend}`);
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = `<path d="${line} V${h} H0 Z" fill="currentColor" opacity=".12"/>
    <path d="${line}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
  return svg;
}

async function openDetails(id) {
  const items = await load();
  const item = items.find((i) => i.id === id);
  if (!item) return closeModal();
  openId = id;
  const fmt = (p) => formatPrice(p, item.currency);
  const prices = item.history.map((pt) => pt.p);

  const list = el("input", { className: "field", value: item.list ?? "", placeholder: "Add to a list…", ariaLabel: "List" });
  list.setAttribute("list", "list-names");
  list.onchange = async () =>
    save((await load()).map((i) => (i.id === id ? { ...i, list: list.value.trim() || undefined } : i)));

  const remove = el("button", { className: "ghost danger" }, icon("trash"), "Remove");
  remove.onclick = () => {
    closeModal();
    removeItem(id);
  };

  modal(
    el(
      "div",
      { className: "m-head" },
      thumb(item, "thumb big"),
      el(
        "div",
        { className: "m-what" },
        el("h2", { id: "m-title" }, item.title),
        el("span", { className: "shop" }, host(item.url)),
        el("span", { className: "when" }, `Checked ${ago(item.checkedAt)}`),
      ),
    ),
    el("div", { className: "m-price" }, el("strong", {}, fmt(prices.at(-1))), badge(item)),
    item.pending && el("p", { className: "note" }, `Saw ${fmt(item.pending.p)} once · confirming`),
    prices.length > 1 && chart(item.history),
    el(
      "dl",
      { className: "facts" },
      fact("Low", fmt(Math.min(...prices))),
      fact("High", fmt(Math.max(...prices))),
      fact("Start", fmt(prices[0])),
    ),
    el(
      "ol",
      { className: "history" },
      ...item.history
        .slice(-30)
        .reverse()
        .map((pt) => el("li", {}, el("span", {}, when(pt.t)), el("span", {}, fmt(pt.p)))),
    ),
    el("div", { className: "m-list" }, list, el("datalist", { id: "list-names" }, ...listNames(items).map((value) => el("option", { value })))),
    el(
      "div",
      { className: "m-actions" },
      el("a", { className: "primary", href: item.url, target: "_blank", rel: "noreferrer" }, icon("open"), "Open page"),
      remove,
    ),
  );
}

const fact = (label, value) => el("div", {}, el("dt", {}, label), el("dd", {}, value));

function toggle(checked, onChange) {
  const box = el("input", { type: "checkbox", className: "switch", checked });
  box.onchange = () => onChange(box.checked, box);
  return box;
}

const setting = (label, hint, control) =>
  el("label", { className: "setting" }, el("span", {}, el("b", {}, label), hint && el("small", {}, hint)), control);

async function openSettings() {
  openId = null;
  const prefs = await getPrefs();
  const every = prefs.every ?? DEFAULT_EVERY;

  const n = el("input", { type: "number", min: 1, max: 999, value: every.n, className: "field num", ariaLabel: "Every" });
  const unit = el(
    "select",
    { className: "field", ariaLabel: "Unit" },
    ...Object.keys(UNITS).map((u) => el("option", { value: u, selected: u === every.unit }, u)),
  );
  const saveEvery = () => {
    n.value = Math.max(1, Math.min(999, Math.round(Number(n.value) || 1)));
    setPrefs({ every: { n: Number(n.value), unit: unit.value } });
  };
  n.onchange = saveEvery;
  unit.onchange = saveEvery;

  const suggest = toggle(prefs.suggest !== false, (on) => setPrefs({ suggest: on }));
  const anyShop = toggle(await chrome.permissions.contains(ANY_SHOP), async (on, box) => {
    const ok = on
      ? await chrome.permissions.request(ANY_SHOP).catch(() => false)
      : await chrome.permissions.remove(ANY_SHOP).catch(() => false);
    if (!ok) box.checked = !on;
  });

  const dashboard = el("input", {
    type: "url",
    className: "field",
    value: prefs.dashboard ?? DASHBOARD,
    placeholder: DASHBOARD,
    ariaLabel: "Dashboard address",
    spellcheck: false,
  });
  dashboard.onchange = async () => {
    const value = dashboard.value.trim() || DASHBOARD;
    if (!URL.canParse(value) || !/^https?:/.test(value)) return toast("Enter an http(s) address", "warn");
    const origin = new URL(value).origin;
    // the dashboard asks the extension for your list: it needs to be let in
    if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      const ok = await chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
      if (!ok) return toast("Dip needs access to that address", "warn");
    }
    await setPrefs({ dashboard: value });
    toast("Dashboard address saved");
  };

  const exportList = el("button", { className: "ghost" }, icon("download"), "Export list");
  exportList.onclick = async () => {
    const blob = new Blob([JSON.stringify(await load(), null, 2)], { type: "application/json" });
    const link = el("a", { href: URL.createObjectURL(blob), download: "dip-export.json" });
    link.click();
    URL.revokeObjectURL(link.href);
  };

  let dev = null;
  if (TEST) {
    const testing = isWatched(await load(), TEST.url);
    const button = el("button", { className: "ghost" }, testing ? "Remove test product" : "Add test product");
    button.onclick = async () => {
      const items = await load();
      await save(
        testing ? items.filter((i) => i.url !== TEST.url) : [newItem(TEST.url, TEST.found()), ...items],
      );
      toast(testing ? "Test product removed" : "Test product added · alerts every minute", "ok");
      openSettings();
    };
    dev = el("div", { className: "dev" }, el("span", { className: "label" }, "Dev build"), button);
  }

  modal(
    el("h2", { id: "m-title" }, "Settings"),
    setting("Check every", null, el("span", { className: "every" }, n, unit)),
    setting("Suggest products", "Offers to watch product pages you open", suggest),
    setting("Any shop", "Lets the Dip web app use this extension", anyShop),
    el("label", { className: "setting stack" }, el("span", {}, el("b", {}, "Dashboard"), el("small", {}, "Where your Dip web app runs")), dashboard),
    el("div", { className: "m-actions" }, exportList),
    dev,
  );
}

// ---------- actions ----------

$("dashboard").append(icon("grid"), "Dashboard");
$("dashboard").onclick = async () => {
  chrome.tabs.create({ url: (await getPrefs()).dashboard ?? DASHBOARD });
  window.close();
};
$("check").append(icon("refresh"));
$("settings").append(icon("sliders"));
$("watch").append(icon("plus"), "Watch this page");
$("q").before(icon("search"));
$("settings").onclick = openSettings;

/**
 * Background checks can only fetch shops the extension may read. Silent when
 * already allowed; must run inside a click handler.
 */
function allow(urls) {
  const origins = [...new Set(urls.filter((u) => u !== TEST?.url).map((u) => `${new URL(u).origin}/*`))];
  return origins.length ? chrome.permissions.request({ origins }).catch(() => false) : true;
}

$("watch").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https?:/.test(tab?.url ?? "")) return toast("Open a product page first", "warn");
  const items = await load();
  if (isWatched(items, tab.url)) return toast("Already watching this", "warn");

  // read the page as rendered, so prices filled in by scripts count too
  const [{ result: html } = {}] = await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: () => document.documentElement.outerHTML })
    .catch(() => []);
  const found = html && extractPrice(html, tab.url);
  if (!found) {
    if (!html) return toast("Can't read this page", "error");
    if (isNotFound(html)) return toast("Page not found", "warn");
    if (/cannot be shipped|doesn.t ship to|does not ship to/i.test(html)) return toast("Doesn't ship to you", "warn");
    if (isUnavailable(html)) return toast("This product is unavailable", "warn");
    return toast("No price found here", "warn", { label: "Pick it", run: () => pick(tab) });
  }
  const item = newItem(tab.url, found);
  await save([item, ...(await load())]);
  chrome.runtime.sendMessage({ type: "probe", id: item.id }).catch(() => {});
  toast("Watching");
  // asked last: the permission dialog may close the popup
  await allow([tab.url]);
};

/** Let the user click the price on the page (picker.js), then step aside. */
async function pick(tab) {
  const ok = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["picker.js"] }).then(
    () => true,
    () => false,
  );
  if (!ok) return toast("Can't read this page", "error");
  await allow([tab.url]); // checks need the shop; may close the popup
  window.close();
}

$("pick").append(icon("target"));
$("pick").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https?:/.test(tab?.url ?? "")) return toast("Open a product page first", "warn");
  if (isWatched(await load(), tab.url)) return toast("Already watching this", "warn");
  pick(tab);
};

// ---------- fair price check ----------

const FAIR = {
  same: ["Same price for everyone", "good", "Without your cookies or account, this page shows the same price."],
  higher: ["You pay more", "bad", "The difference comes from your cookies or account: a personal price."],
  lower: ["You pay less", "good", "Your cookies or account get a lower price: a member price, a coupon or a personal offer."],
  unknown: ["Can't compare here", "warn", "This shop fills its price in with scripts, or shows another currency without your cookies."],
};

$("fair").append(icon("scale"));
$("fair").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https?:/.test(tab?.url ?? "")) return toast("Open a product page first", "warn");
  $("fair").disabled = true;
  // Runs in the tab, so it needs no extra permission: the same plain page
  // twice, as you and as a visitor without your cookies.
  const [{ result } = {}] = await chrome.scripting
    .executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const get = (credentials) =>
          fetch(location.href, { credentials, cache: "no-store" }).then((r) => (r.ok ? r.text() : ""), () => "");
        const [mine, anyone] = await Promise.all([get("include"), get("omit")]);
        return { mine, anyone, text: document.body?.innerText ?? "" };
      },
    })
    .catch(() => []);
  $("fair").disabled = false;
  if (!result) return toast("Can't read this page", "error");

  const read = (html) => (html && extractPrice(html, tab.url)) || null;
  const [mine, anyone] = [read(result.mine), read(result.anyone)];
  const { verdict, pct, disclosed } = fairPrice(mine, anyone, result.text);
  const [headline, kind, why] = FAIR[verdict];
  const fmt = (f) => (f ? formatPrice(f.price, f.currency) : "–");
  modal(
    el("h2", { id: "m-title" }, "Fair price check"),
    el(
      "div",
      { className: "m-price" },
      el("span", { className: `chip ${kind}` }, pct ? `${headline} · ${Math.abs(pct).toFixed(1)}%` : headline),
    ),
    el("dl", { className: "facts two" }, fact("You", fmt(mine)), fact("Without cookies", fmt(anyone))),
    disclosed && el("p", { className: "note" }, "This page says its price was set by an algorithm using your personal data."),
    el("p", { className: "hint" }, why),
  );
};

$("check").onclick = async () => {
  await allow((await load()).map((i) => i.url));
  $("check").disabled = true;
  await chrome.runtime.sendMessage("check");
  $("check").disabled = false;
  toast("Prices checked");
};

render();
