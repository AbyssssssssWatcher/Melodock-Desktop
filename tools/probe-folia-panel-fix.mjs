/**
 * @file tools/probe-folia-panel-fix.mjs
 * @description F 模式两项修复的真机验收：
 *  ① 播放页不出现「等待外部输入 / now-playing 服务 / STAGE / 等待」任一文案
 *  ② 左上角返回按钮：指针在 120×120 热区里来回移动 10 次仍保持显示，点击能进到客人页面
 *
 * 用法：node tools/probe-folia-panel-fix.mjs
 * 前置：应用以 MELODOCK_DEBUG_PORT=9222 启动（宿主页 localhost:3000/main_window）
 */
import { WebSocket } from "ws";

const PORT = Number(process.env.MELODOCK_DEBUG_PORT ?? 9222);
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const host = targets.find((t) => String(t.url).includes("main_window"));
if (!host) {
    console.error("找不到宿主页", targets.map((t) => t.url));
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
};
const click = async (x, y) => {
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", pointerType: "mouse" });
    await sleep(80);
    await call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, pointerType: "mouse" });
    await sleep(60);
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, pointerType: "mouse" });
};
const rightClick = async (x, y) => {
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", pointerType: "mouse" });
    await sleep(80);
    await call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", clickCount: 1, pointerType: "mouse" });
    await sleep(60);
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", clickCount: 1, pointerType: "mouse" });
};

/** 进入 F 模式（若已在模式里则直接复用） */
const enterMode = async () => {
    const already = await evalHost(`!!document.querySelector('.folia-mode webview')`);
    if (already) return "already";
    const clicked = await evalHost(`(() => {
        const btn = document.querySelector('.folia-entry-btn');
        if (!btn) return false;
        btn.click();
        return true;
    })()`);
    if (!clicked) throw new Error("找不到 .folia-entry-btn");
    for (let i = 0; i < 80; i += 1) {
        const ready = await evalHost(`!!document.querySelector('.folia-mode webview')`);
        if (ready) break;
        await sleep(250);
    }
    await sleep(2500);
    return "entered";
};

/** 读 guest 文本 + 返回按钮状态 */
const readGuest = async (tag) => {
    const raw = await evalHost(`(async () => {
        const wv = document.querySelector('.folia-mode webview');
        if (!wv) return JSON.stringify({ tag: ${JSON.stringify(tag)}, missing: true });
        return await wv.executeJavaScript("JSON.stringify((()=>{" +
            "const text=document.body.innerText.replace(/\\\\s+/g,' ');" +
            "const b=document.querySelector('[aria-label=\\"返回主页\\"]');" +
            "const r=b?b.getBoundingClientRect():null;" +
            "return {tag:'" + ${JSON.stringify(tag)} + "',hash:location.hash,text:text.slice(0,160)," +
            "hitEmpty:text.includes('等待外部输入'),hitWaiting:text.includes('等待'),hitStage:/STAGE/i.test(text),hitNpService:text.includes('now-playing 服务')," +
            "back:{found:!!b,opacity:b?getComputedStyle(b).opacity:null,pe:b?getComputedStyle(b).pointerEvents:null,x:r?Math.round(r.x):null,y:r?Math.round(r.y):null}};" +
            "})())", true);
    })()`);
    return JSON.parse(raw);
};

const result = { steps: [] };
result.steps.push({ step: "enter", mode: await enterMode() });

// 顶栏几何
const top = await evalHost(`JSON.stringify((() => {
    const el = document.querySelector('.folia-mode--top');
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { left: Math.round(r.left), height: Math.round(r.height), opacity: cs.opacity, region: cs.getPropertyValue('-webkit-app-region') };
})())`);
result.topBar = JSON.parse(top);

// ① 文案检测（有歌场景）
result.steps.push({ step: "text-with-song", guest: await readGuest("with-song") });

// ② 指针在左上角热区来回 10 次
const hover = [];
for (let i = 0; i < 10; i += 1) {
    await move(40 + (i % 2) * 30, 60 + (i % 2) * 20);
    await sleep(70);
    const g = await readGuest(`hover-${i}`);
    hover.push({ i, at: `${40 + (i % 2) * 30},${60 + (i % 2) * 20}`, opacity: g.back?.opacity, pe: g.back?.pe, found: g.back?.found });
    await move(90 - (i % 2) * 25, 100 - (i % 2) * 15);
    await sleep(70);
}
result.hover = hover;

// 顶部条悬停（x≥132）——宿主 chrome 应该稳定到 opacity 1
await move(900, 24);
await sleep(300);
const barHover = await evalHost(`getComputedStyle(document.querySelector('.folia-mode--top')).opacity`);
await sleep(1200);
const barHoverLater = await evalHost(`getComputedStyle(document.querySelector('.folia-mode--top')).opacity`);
result.barHover = { immediate: barHover, after1500ms: barHoverLater };

// 返回按钮是否真的可点（命中测试：elementFromPoint 在 guest 里应落到 button）
const hitGuest = await evalHost(`(async () => {
    const wv = document.querySelector('.folia-mode webview');
    return await wv.executeJavaScript("JSON.stringify((()=>{const el=document.elementFromPoint(38,44);return {tag:el?el.tagName:null,cls:el?String(el.className).slice(0,60):null,aria:el?el.getAttribute('aria-label'):null}})())", true);
})()`);
result.guestHitTest = JSON.parse(hitGuest);

// 状态保存，供下一步（点击/右键）探针使用
const beforeClickHash = await evalHost(`(async () => { const wv=document.querySelector('.folia-mode webview'); return await wv.executeJavaScript('location.hash', true); })()`);
await click(38, 44);
await sleep(1800);
const afterClickHash = await evalHost(`(async () => { const wv=document.querySelector('.folia-mode webview'); if(!wv) return 'mode-gone'; return await wv.executeJavaScript('location.hash', true); })()`);
result.backClick = { before: beforeClickHash, after: afterClickHash, navigated: beforeClickHash !== afterClickHash };

ws.close();
console.log(JSON.stringify(result, null, 2));