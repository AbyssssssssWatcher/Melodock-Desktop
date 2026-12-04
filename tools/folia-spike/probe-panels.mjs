import WebSocket from "ws";
import { writeFile } from "node:fs/promises";
import { appendFileSync, writeFileSync } from "node:fs";
const LOG = "D:/AI/Code/music-free/tools-out/panels.log";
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
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); s.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout" + method)); } }, 25000); });
  return { send, close: () => s.close() };
};
const evaluate = async (c, e) => { try { const r = await c.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? "__err" : r.result.value; } catch { return "__timeout"; } };
try {
  const g = await connect((await list()).find((t) => t.type === "webview" && t.url.includes("melo=player")));
  await g.send("Runtime.enable");
  const vp = await evaluate(g, `({ w: innerWidth, h: innerHeight })`);
  await g.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(vp.w/2), y: vp.h - 60, button: "none" });
  await sleep(1500);
  const all = await evaluate(g, `Array.from(document.querySelectorAll('button')).map(b => { const r = b.getBoundingClientRect(); return { a: b.getAttribute('aria-label') || '', x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), w: Math.round(r.width) }; }).filter(o => o.a)`);
  const find = (label) => (all || []).find((o) => o.a.includes(label));
  for (const label of ["字幕调节", "选择可视化"]) {
    const b = find(label);
    log("[" + label + "] " + JSON.stringify(b));
    if (!b) continue;
    await g.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.x, y: b.y, button: "none" });
    await sleep(300);
    await g.send("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", clickCount: 1 });
    await g.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", clickCount: 1 });
    await sleep(2000);
    log("  text: " + String(await evaluate(g, `document.body.innerText.replace(/\\n+/g,' | ').slice(0, 260)`)));
    const png = await g.send("Page.captureScreenshot", { format: "png" });
    await writeFile("D:/AI/Code/music-free/tools-out/folia-" + label + ".png", Buffer.from(png.data, "base64"));
    log("  shot folia-" + label + ".png");
    // Esc 关掉
    await g.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await g.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(1200);
  }
  g.close();
} catch (error) {
  log("[error] " + (error && error.message ? error.message : String(error)));
} finally {
  process.exit(0);
}
