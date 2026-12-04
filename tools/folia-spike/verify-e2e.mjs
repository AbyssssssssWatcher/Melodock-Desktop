/**
 * @file verify-e2e.mjs
 * @description Folia 模式端到端验收：进模式 → 舞台出画 → 资料库有数据 → 大棚改样式 →
 * 大棚内点返回自动收掉面板 → 舞台按新样式重建。
 * 运行：node tools/folia-spike/verify-e2e.mjs
 */
import WebSocket from "ws";
import { writeFile } from "node:fs/promises";

const OUT = "D:/AI/Code/music-free/tools-out";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = async () => (await fetch("http://127.0.0.1:9222/json/list")).json();

const connect = async (target) => {
  const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 128 * 1024 * 1024 });
  await new Promise((res, rej) => { socket.once("open", res); socket.once("error", rej); });
  let seq = 0;
  const pending = new Map();
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id && pending.has(message.id)) {
      const p = pending.get(message.id);
      pending.delete(message.id);
      message.error ? p.reject(new Error(JSON.stringify(message.error))) : p.resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { send, close: () => socket.close() };
};

const evaluate = async (client, expression) => {
  const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) return { __error: result.exceptionDetails.text };
  return result.result.value;
};

const shot = async (client, name) => {
  const png = await client.send("Page.captureScreenshot", { format: "png" });
  await writeFile(`${OUT}/${name}.png`, Buffer.from(png.data, "base64"));
  return name;
};

const host = await connect((await list()).find((t) => t.type === "page"));
await host.send("Runtime.enable");

console.log("[1] 进模式:", await evaluate(host, `(() => { if (document.querySelector('.folia-mode')) return 'already'; const card = document.querySelector('.hero-card--folia'); if (!card) return 'no-card'; card.click(); return 'clicked'; })()`));
await sleep(10000);
console.log("[2] 舞台:", await evaluate(host, `JSON.stringify({ stage: !!document.querySelector('.folia-mode--stage webview'), panel: !!document.querySelector('.folia-mode--appearance-webview') })`));

const stageTarget = async () => (await list()).find((t) => t.type === "webview" && t.url.includes("obsSource=now-playing"));
let stage = await stageTarget();
if (stage) {
  const g = await connect(stage);
  await g.send("Runtime.enable");
  await sleep(1200);
  console.log("[3] 舞台状态:", JSON.stringify(await evaluate(g, `({ root: document.getElementById('root')?.children.length ?? -1, canvas: document.querySelectorAll('canvas').length, text: document.body.innerText.replace(/\\n+/g,' | ').slice(0, 80) })`)));
  console.log("    截图:", await shot(g, "e2e-stage-1"));
  g.close();
}

console.log("[4] 开资料库:", await evaluate(host, `(() => { document.querySelector('[title^="资料库"]').click(); return 'ok'; })()`));
await sleep(8000);
const libTarget = (await list()).find((t) => t.type === "webview" && t.url.includes("melo=library"));
if (libTarget) {
  const g = await connect(libTarget);
  await g.send("Runtime.enable");
  await sleep(2000);
  console.log("[5] 资料库:", await evaluate(g, `(() => { const t = document.body.innerText.replace(/\\n+/g,' | '); return t.slice(0, 120) + ' || covers=' + document.querySelectorAll('img').length; })()`));
  g.close();
}
await evaluate(host, `(() => { document.querySelector('[title^="资料库"]').click(); return 'ok'; })()`);
await sleep(2500);

console.log("[6] 开大棚:", await evaluate(host, `(() => { document.querySelector('[title^="外观设置"]').click(); return 'ok'; })()`));
await sleep(8000);
const panelTarget = (await list()).find((t) => t.type === "webview" && t.url.includes("melo=settings"));
if (!panelTarget) { console.log("!! 大棚没起来"); process.exit(1); }
let guest = await connect(panelTarget);
await guest.send("Runtime.enable");
await sleep(2500);
console.log("[7] 大棚:", await evaluate(guest, `(() => { const t = document.body.innerText.replace(/\\n+/g,' | '); return t.includes('歌词样式') ? 'modal-ok' : 'no-modal:' + t.slice(0, 100); })()`));
console.log("    样式按钮:", JSON.stringify(await evaluate(guest, `Array.from(document.querySelectorAll('button')).map(b => (b.innerText||'').trim()).filter(t => t && t.length <= 3).slice(0, 24)`)));
console.log("[8] 选样式:", await evaluate(guest, `(() => { const want = ['花火','商籁','町景','莫奈']; const btn = Array.from(document.querySelectorAll('button')).find(b => want.includes((b.innerText||'').trim())); if (!btn) return 'no-btn'; btn.click(); return 'clicked:' + (btn.innerText||'').trim(); })()`));
await sleep(1500);
console.log("[9] 存到哪:", await evaluate(guest, `JSON.stringify(Object.keys(localStorage).filter(k => /visualizer/i.test(k)).map(k => [k, String(localStorage.getItem(k)).slice(0, 24)]))`));
console.log("[10] 点返回:", await evaluate(guest, `(() => { const back = Array.from(document.querySelectorAll('button')).find(b => /返回|back/i.test(b.getAttribute('aria-label') || b.title || '')); if (!back) return 'no-back-btn'; back.click(); return 'clicked-back'; })()`));
guest.close();
await sleep(2500);
console.log("[11] 面板是否自动收掉:", await evaluate(host, `JSON.stringify({ panel: !!document.querySelector('.folia-mode--appearance-webview') })`));
await sleep(7000);
stage = await stageTarget();
if (stage) {
  const g = await connect(stage);
  await g.send("Runtime.enable");
  await sleep(2000);
  console.log("[12] 重建后的舞台:", JSON.stringify(await evaluate(g, `({ root: document.getElementById('root')?.children.length ?? -1, canvas: document.querySelectorAll('canvas').length, text: document.body.innerText.replace(/\\n+/g,' | ').slice(0, 80) })`)));
  console.log("     截图:", await shot(g, "e2e-stage-2"));
  g.close();
}
host.close();
