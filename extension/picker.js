// "Pick the price": injected by the popup on a page where Dip found no price.
// The user clicks the price; Dip remembers where it is and reads it from the
// same place on every check. Self-contained: it runs in the shop's page.
(() => {
  if (document.getElementById("dip-picker")) return;
  const host = document.createElement("div");
  host.id = "dip-picker";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .box {
        position: fixed; z-index: 2147483646; pointer-events: none; display: none;
        border: 2px solid #30d158; border-radius: 6px; background: rgb(48 209 88 / .14);
        box-shadow: 0 0 0 4000px rgb(0 0 0 / .18); transition: all .06s ease-out;
      }
      .bar {
        position: fixed; z-index: 2147483647; top: 16px; left: 50%; transform: translateX(-50%);
        display: flex; align-items: center; gap: 10px; padding: 8px 8px 8px 12px;
        border-radius: 999px; background: #151518; color: #f4f4f6; border: 1px solid #2c2c33;
        box-shadow: 0 12px 40px rgb(0 0 0 / .35); white-space: nowrap;
        font: 600 13px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        animation: in .2s ease-out;
      }
      @keyframes in { from { opacity: 0; transform: translate(-50%, -6px); } }
      @media (prefers-reduced-motion: reduce) { .bar, .box { animation: none; transition: none; } }
      .bar svg { flex: none; border-radius: 6px; }
      .bar.ok { color: #30d158; }
      .bar.bad { color: #ff7a70; }
      button {
        border: 0; border-radius: 999px; padding: 5px 11px; background: #26262c; color: #f4f4f6;
        font: inherit; cursor: pointer;
      }
      button:focus-visible { outline: 2px solid #30d158; outline-offset: 2px; }
    </style>
    <div class="box"></div>
    <div class="bar" role="status">
      <svg width="20" height="20" viewBox="0 0 512 512" aria-hidden="true">
        <rect width="512" height="512" rx="112" fill="#000"/>
        <polyline points="112,184 216,288 288,216 384,312" fill="none" stroke="#fff" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="384" cy="312" r="36" fill="#30d158"/>
      </svg>
      <span class="say">Click the price you want to watch</span>
      <button class="cancel">Cancel <kbd>Esc</kbd></button>
    </div>`;
  const box = root.querySelector(".box");
  const bar = root.querySelector(".bar");
  const say = (text, kind = "") => {
    bar.className = `bar ${kind}`;
    root.querySelector(".say").textContent = text;
  };
  let target = null;

  const onMove = (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el === host) return;
    target = el;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display: "block", left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
  };

  const onClick = async (e) => {
    if (e.composedPath().includes(host)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!target) return;
    const text = (target.getAttribute("content") ?? target.innerText ?? "").trim().slice(0, 200);
    const meta = (p) => document.querySelector(`meta[property="${p}"], meta[name="${p}"]`)?.content;
    say("Adding…");
    const reply = await chrome.runtime
      .sendMessage({
        type: "picked",
        url: location.href,
        selector: selectorOf(target),
        text,
        title: meta("og:title") ?? document.querySelector("h1")?.innerText?.trim() ?? document.title,
        image: meta("og:image") ?? null,
        html: document.documentElement.outerHTML,
      })
      .catch((err) => ({ error: err.message }));
    if (reply?.error) return say(`${reply.error}. Try another spot.`, "bad");
    say(`Watching · ${text}`, "ok");
    root.querySelector(".cancel").remove();
    unlisten();
    setTimeout(stop, 1600);
  };

  const onKey = (e) => e.key === "Escape" && stop();

  function unlisten() {
    removeEventListener("mousemove", onMove, true);
    removeEventListener("click", onClick, true);
    removeEventListener("keydown", onKey, true);
  }

  function stop() {
    unlisten();
    host.remove();
  }

  // A selector that finds this element again in a fresh copy of the page:
  // a unique id if it has one, else its path, with "price"-like class names
  // where they help and positions where they're needed.
  function selectorOf(el) {
    const parts = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      if (node.id && !/\d{4,}/.test(node.id) && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.localName;
      const named = [...node.classList].filter((c) => /price|amount|cost/i.test(c) && !/\d{4,}/.test(c));
      if (named.length) part += named.map((c) => `.${CSS.escape(c)}`).join("");
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.localName === node.localName) : [];
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      parts.unshift(part);
    }
    return parts.join(" > ");
  }

  root.querySelector(".cancel").onclick = stop;
  addEventListener("mousemove", onMove, true);
  addEventListener("click", onClick, true);
  addEventListener("keydown", onKey, true);
  document.documentElement.append(host);
})();
