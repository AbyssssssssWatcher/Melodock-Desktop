import WebSocket from "ws";
import { writeFile } from "node:fs/promises";
import { appendFileSync, writeFileSync } from "node:fs";
const LOG = "D:/AI/Code/music-free/tools-out/chrome.log";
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
const evaluate = async (c, e) => { try { const r = await c.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? "__err" : r.result.value; } catch { return "__timeout"; } };
try {
  const st = (await list()).find((t) => t.type === "webview" && t.url.includes("melo=player"));
  if (!st) { log("no stage"); process.exit(0); }
  const g = await connect(st);
  await g.send("Runtime.enable");
  const vp = await evaluate(g, `({ w: innerWidth, h: innerHeight })`);
  log("[viewport] " + JSON.stringify(vp));
  const cx = Math.round(vp.w / 2);
  const by = vp.h - 14;
  // 鼠标移到控制栏，等展开动画
  await g.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: by - 10, button: "none" });
  await sleep(900);
  await g.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: by - 4, button: "none" });
  await sleep(1600);
  log("[bar text] " + await evaluate(g, `document.body.innerText.replace(/\\n+/g,' | ').slice(0,200)`));
  let png = await g.send("Page.captureScreenshot", { format: "png" });
  await writeFile("D:/AI/Code/music-free/tools-out/folia-bar-expanded.png", Buffer.from(png.data, "base64"));
  log("[shot] folia-bar-expanded.png");
  // 右下角面板按钮
  const btn = await evaluate(g, `(() => { const b = Array.from(document.querySelectorAll('button')).filter(x => { const r = x.getBoundingClientRect(); return r.top > innerHeight - 120 && r.left > innerWidth - 120; }); return b.map(x => ({ t: (x.title||x.getAttribute('aria-label')||x.innerText||'').slice(0,20), r: x.getBoundingClientRect().toJSON() })); })()`);
  log("[corner buttons] " + JSON.stringify(btn).slice(0, 400));
  if (Array.isArray(btn) && btn.length) {
    const r = btn[0].r;
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    await g.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await sleep(300);
    await g.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await g.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await sleep(1600);
    log("[panel text] " + await evaluate(g, `document.body.innerText.replace(/\\n+/g,' | ').slice(0, 400)`));
    png = await g.send("Page.captureScreenshot", { format: "png" });
    await writeFile("D:/AI/Code/music-free/tools-out/folia-panel.png", Buffer.from(png.data, "base64"));
    log("[shot] folia-panel.png");
  }
  g.close();
} catch (error) {
  log("[error] " + (error && error.message ? error.message : String(error)));
} finally {
  process.exit(0);
}
