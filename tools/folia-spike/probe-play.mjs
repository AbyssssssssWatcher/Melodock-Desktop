import WebSocket from "ws";
import { writeFile } from "node:fs/promises";
import { appendFileSync, writeFileSync } from "node:fs";
const LOG = "D:/AI/Code/music-free/tools-out/play.log";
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
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); s.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout " + method)); } }, 25000); });
  return { send, close: () => s.close() };
};
const evaluate = async (c, e) => { try { const r = await c.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? "__err" : r.result.value; } catch { return "__timeout"; } };
const click = async (c, x, y) => {
  await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await sleep(250);
  await c.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await c.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};
try {
  const state = { paused: null, track: null, pos: null };
  const ws = new WebSocket("ws://127.0.0.1:9863/api/ws/lyric", { perMessageDeflate: false });
  await new Promise((r) => ws.once("open", r));
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.event === "PlayerPauseState") { state.paused = m.data?.isPaused; state.pos = m.data?.seekbarCurrentPosition; }
    if (m.event === "Track") state.track = m.data?.title;
  });
  await sleep(2000);
  log("[before] paused=" + state.paused + " pos=" + state.pos + " track=" + state.track);
  const g = await connect((await list()).find((t) => t.type === "webview" && t.url.includes("melo=player")));
  await g.send("Runtime.enable");
  const vp = await evaluate(g, `({ w: innerWidth, h: innerHeight })`);
  // 悬停唤出胶囊
  await g.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(vp.w/2), y: vp.h - 60, button: "none" });
  await sleep(1600);
  const pos = await evaluate(g, `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => { const r = x.getBoundingClientRect(); return r.width === 48 && r.height === 48 && r.top > innerHeight - 120; }); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), d: b.disabled }; })()`);
  log("[playBtn] " + JSON.stringify(pos));
  if (pos) {
    await click(g, pos.x, pos.y);
    await sleep(3500);
    log("[after click] paused=" + state.paused + " pos=" + state.pos + " track=" + state.track);
    const png = await g.send("Page.captureScreenshot", { format: "png" });
    await writeFile("D:/AI/Code/music-free/tools-out/play-after.png", Buffer.from(png.data, "base64"));
    log("[shot] play-after.png");
  }
  g.close();
  ws.close();
} catch (error) {
  log("[error] " + (error && error.message ? error.message : String(error)));
} finally {
  process.exit(0);
}
