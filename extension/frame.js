// Runs in the frames of shops Dip may read (registered in background.js), but
// only does anything inside Dip's own hidden frame (offscreen.js): it hands
// that frame's HTML to the extension, and to nobody else.
if (window !== top && location.ancestorOrigins?.[0] === `chrome-extension://${chrome.runtime.id}`) {
  addEventListener("message", (e) => {
    if (e.origin !== `chrome-extension://${chrome.runtime.id}` || e.data?.dip !== "html") return;
    e.source.postMessage({ dip: "html", id: e.data.id, html: document.documentElement.outerHTML }, e.origin);
  });
}
