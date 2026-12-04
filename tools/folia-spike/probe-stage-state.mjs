import WebSocket from "ws";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = async () => (await fetch("http://127.0.0.1:9222/json/list")).json();
const connect = async (t) => {
  const s = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
  await new Promise((res, rej) => { s.once("open", res); s.once("error", rej); });
  let seq = 0; const pending = new Map();
  s.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); s.send(JSON.stringify({ id, method, params })); });
  return { send, close: () => s.close() };
};
const evaluate = async (c, e) => { const r = await c.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) return { __error: r.exceptionDetails.text }; return r.result.value; };

const targets = await list();
const page = targets.find((t) => t.type === "page");
const host = await connect(page);
await host.send("Runtime.enable");
console.log("[mode]", await evaluate(host, `(() => { if (document.querySelector(".folia-mode")) return "already"; const c = document.querySelector(".hero-card--folia"); if (!c) return "no-card"; c.click(); return "clicked"; })()`));
await sleep(10000);
host.close();

const after = await list();
const stage = after.find((t) => t.type === "webview" && t.url.includes("now-playing"));
if (!stage) { console.log("no stage"); process.exit(0); }
const guest = await connect(stage);
await guest.send("Runtime.enable");
await sleep(1500);
console.log("[state]", JSON.stringify(await evaluate(guest, `({
  rootKids: document.getElementById("root") ? document.getElementById("root").children.length : -1,
  canvases: document.querySelectorAll("canvas").length,
  text: document.body.innerText.replace(/\\n+/g, " | ").slice(0, 200),
  asset: Array.from(document.querySelectorAll("script[src]")).map(s => s.src.split("/").pop())
})`)));
const shot = await guest.send("Page.captureScreenshot", { format: "png" });
const { writeFile } = await import("node:fs/promises");
await writeFile("D:/AI/Code/music-free/tools-out/stage-final.png", Buffer.from(shot.data, "base64"));
console.log("[shot] stage-final.png");
guest.close();
