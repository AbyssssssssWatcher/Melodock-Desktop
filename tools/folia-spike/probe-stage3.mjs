import WebSocket from "ws";
import { writeFile } from "node:fs/promises";
import { appendFileSync, writeFileSync } from "node:fs";
const LOG = "D:/AI/Code/music-free/tools-out/stage3.log";
writeFileSync(LOG, "");
const log = (s) => appendFileSync(LOG, s + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = async () => (await fetch("http://127.0.0.1:9222/json/list")).json();
const connect = async (t) => {
  if (!t) throw new Error("no target");
  const s = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 128 * 1024 * 1024 });
  await new Promise((res, rej) => { s.once("open", res); s.once("error", rej); });
  let seq = 0; const pending = new Map();
  s.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    s.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout " + method)); } }, 25000);
  });
  return { send, close: () => s.close() };
};
const evaluate = async (c, e) => { try { const r = await c.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? "__err:" + JSON.stringify(r.exceptionDetails).slice(0,300) : r.result.value; } catch { return "__timeout"; } };
try {
  const host = await connect((await list()).find((t) => t.type === "page"));
  await host.send("Runtime.enable");
  log("[enter] " + await evaluate(host, `(() => { const c = document.querySelector('.hero-card--folia'); if (!c) return 'no-card'; c.click(); return 'ok'; })()`));
  await sleep(16000);
  const wv = (await list()).filter((t) => t.type === "webview");
  log("[webviews] " + wv.map((t) => t.url.replace("http://127.0.0.1:9863/", "")).join(" || "));
  const st = wv.find((t) => t.url.includes("melo=player"));
  if (st) {
    const g = await connect(st);
    await g.send("Runtime.enable");
    await sleep(4000);
    log("[stage] " + JSON.stringify(await evaluate(g, `({ root: document.getElementById('root')?.children.length ?? -1, surface: document.documentElement.dataset.meloSurface || 'none', text: document.body.innerText.replace(/\\n+/g,' | ').slice(0, 220), canvases: document.querySelectorAll('canvas').length })`)));
    const png = await g.send("Page.captureScreenshot", { format: "png" });
    await writeFile("D:/AI/Code/music-free/tools-out/stage-player.png", Buffer.from(png.data, "base64"));
    log("[shot] stage-player.png");
    g.close();
  }
  const png2 = await host.send("Page.captureScreenshot", { format: "png" });
  await writeFile("D:/AI/Code/music-free/tools-out/stage-player-host.png", Buffer.from(png2.data, "base64"));
  log("[shot] stage-player-host.png");
} catch (error) {
  log("[error] " + (error && error.message ? error.message : String(error)));
} finally {
  process.exit(0);
}
