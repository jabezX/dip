// The background script's DOM (see "hidden pages" in background.js).
//   select: the text of one element of a page, for prices the user picked
//   render: a page after its scripts ran, loaded in an invisible frame
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.target !== "offscreen") return;
  const work = message.type === "select" ? new Promise((ok) => ok(select(message))) : render(message);
  work.then(reply, () => reply(null));
  return true;
});

function select({ html, selector }) {
  const node = new DOMParser().parseFromString(html, "text/html").querySelector(selector);
  return node ? (node.getAttribute("content") ?? node.textContent) : null;
}

let last = 0;
function render({ url, settle = 1500 }) {
  const id = ++last;
  const frame = document.createElement("iframe");
  // no top navigation, no popups: a shop can't break out of the frame
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
  frame.style.cssText = "width:1280px;height:900px;border:0";
  frame.src = url;
  return new Promise((resolve) => {
    let ask;
    const done = (html) => {
      removeEventListener("message", onMessage);
      clearInterval(ask);
      clearTimeout(timer);
      frame.remove();
      resolve(html);
    };
    // frame.js, inside the shop's page, answers with its HTML
    const onMessage = (e) => e.source === frame.contentWindow && e.data?.dip === "html" && e.data.id === id && done(e.data.html);
    frame.onload = () => {
      clearInterval(ask);
      // prices often arrive just after load; then ask until frame.js answers
      setTimeout(() => {
        ask = setInterval(() => frame.contentWindow?.postMessage({ dip: "html", id }, "*"), 400);
      }, settle);
    };
    const timer = setTimeout(() => done(null), 25_000);
    addEventListener("message", onMessage);
    document.body.append(frame);
  });
}
