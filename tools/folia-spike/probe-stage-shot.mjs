import WebSocket from "ws";
import { writeFile } from "node:fs/promises";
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
const t = (await list()).find((x) => x.type === "webview" && x.url.includes("obsSource=now-playing"));
if (!t) { console.log("no stage"); process.exit(0); }
const g = await connect(t);
await g.send("Runtime.enable");
await sleep(1200);
const name = process.argv[2] || "stage";
console.log("[dom]", JSON.stringify(await evaluate(g, `({
  html: document.querySelector('.folia-subtitle-layer') ? document.querySelector('.folia-subtitle-layer').innerText.replace(/\\n+/g,' / ').slice(0,160) : "no-layer",
  lines: document.querySelectorAll('[class*=lyric]').length,
  canvases: document.querySelectorAll('canvas').length,
  text: document.body.innerText.replace(/\\n+/g,' | ').slice(0,160)
})`)));
const shot = await g.send("Page.captureScreenshot", { format: "png" });
await writeFile(`D:/AI/Code/music-free/tools-out/${name}.png`, Buffer.from(shot.data, "base64"));
console.log("[shot]", `${name}.png`);
g.close();
