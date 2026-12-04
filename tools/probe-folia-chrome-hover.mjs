/**
 * @file tools/probe-folia-chrome-hover.mjs
 * @description 在 Folia 模式里用 CDP 派发真实鼠标事件，验证：
 *  - 顶栏拖拽区（`-webkit-app-region: drag`）是否吞掉 hover（computed opacity 是否从 0.42 → 1）
 *  - guest 里 Folia 自己的「返回主页」按钮 opacity / 可命中性
 *  - 左上角热区里 elementFromPoint 落到谁身上
 */
import { WebSocket } from "ws";

const PORT = 9222;
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const host = targets.find((t) => String(t.url).includes("main_window"));
if (!host) {
    console.error("host target 不存在", targets.map((t) => t.url));
    process.exit(1);
}
const ws = new WebSocket(host.webSocketDebuggerUrl);
await new Promise((res, rej) => {
    ws.once("open", res);
    ws.once("error", rej);
});
let seq = 0;
const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
        const id = (seq += 1);
        const onMessage = (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.id !== id) return;
            ws.off("message", onMessage);
            if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
            else resolve(msg.result);
        };
        ws.on("message", onMessage);
        ws.send(JSON.stringify({ id, method, params }));
    });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await call("Runtime.enable");

const evalHost = async (expr) => {
    const r = await call("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
};

const move = async (x, y) => {
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", pointerType: "mouse" });
    await sleep(260);
};

const state = async (tag) => {
    const raw = await evalHost(`JSON.stringify((() => {
      const top = document.querySelector('.folia-mode--top');
      const exit = document.querySelector('.folia-mode--exit');
      const guest = document.querySelector('.folia-mode webview');
      return {
        tag: ${JSON.stringify(tag)},
        topOpacity: top ? getComputedStyle(top).opacity : null,
        exitRect: exit ? JSON.stringify(exit.getBoundingClientRect()) : null,
        hit: (() => { const el = document.elementFromPoint(30, 30); return el ? el.tagName + '.' + String(el.className).slice(0,50) : null; })(),
        guestSrc: guest ? guest.getAttribute('src') : null,
      };
    })())`);
    return JSON.parse(raw);
};

const out = [];
out.push(await state("idle-no-pointer"));

// 1) 移进底部（保证有 mousemove 进 renderer）
await move(700, 600);
out.push(await state("pointer-bottom"));

// 2) 移进顶栏拖拽区中间（无按钮处）→ 看 :hover 是否生效
await move(700, 24);
out.push(await state("pointer-top-drag-middle"));

// 3) 移进顶部左侧（Folia 返回按钮位置）
await move(38, 34);
out.push(await state("pointer-top-left"));

// 4) 轻微移动（保持在同一热区里）
await move(64, 30);
await sleep(1200);
out.push(await state("pointer-top-left-nudge"));

// 5) 移出热区
await move(700, 600);
await sleep(600);
out.push(await state("pointer-back-bottom"));

// guest 里自身的返回按钮状态
const guestInfo = await evalHost(`(async () => {
  const wv = document.querySelector('.folia-mode webview');
  if (!wv) return 'no webview';
  return await wv.executeJavaScript("JSON.stringify((()=>{const b=document.querySelector('[aria-label=\\"返回主页\\"]');if(!b)return {found:false};const r=b.getBoundingClientRect();const cs=getComputedStyle(b);let p=b;const chain=[];while(p&&p!==document.body){const s=getComputedStyle(p);chain.push(p.tagName+'.'+String(p.className||'').slice(0,40)+' op='+s.opacity+' pe='+s.pointerEvents);p=p.parentElement;}return {found:true,rect:{x:r.x,y:r.y,w:r.width,h:r.height},opacity:cs.opacity,pe:cs.pointerEvents,chain:chain.slice(0,6)}})())", true);
})()`);

ws.close();
console.log(JSON.stringify({ states: out, guestInfo: JSON.parse(guestInfo) }, null, 2));