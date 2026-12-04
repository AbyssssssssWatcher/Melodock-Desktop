/**
 * @file tools/probe-folia-rightclick.mjs
 * @description 验证 F 模式里「右键 → POST /melo/command {name:'back-to-md'}」
 * 这条客人页手势确实会发出（宿主里那半段由主进程转发，重启后整体生效）。
 */
import { WebSocket } from "ws";

const PORT = Number(process.env.MELODOCK_DEBUG_PORT ?? 9222);
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const host = targets.find((t) => String(t.url).includes("main_window"));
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

const modeOn = await evalHost(`!!document.querySelector('.folia-mode webview')`);
if (!modeOn) {
    await evalHost(`document.querySelector('.folia-entry-btn')?.click()`);
    for (let i = 0; i < 80; i += 1) {
        if (await evalHost(`!!document.querySelector('.folia-mode webview')`)) break;
        await sleep(250);
    }
    await sleep(3000);
}

const guest = (code) =>
    evalHost(`(async () => {
        const wv = document.querySelector('.folia-mode webview');
        if (!wv) return 'NO_WEBVIEW';
        return await wv.executeJavaScript(${JSON.stringify(code)}, true);
    })()`);

/** 等到 webview 真的挂上（src 非空） */
const waitWebview = async () => {
    for (let i = 0; i < 100; i += 1) {
        const ok = await evalHost(`(() => {
            const wv = document.querySelector('.folia-mode webview');
            return Boolean(wv && wv.getAttribute('src'));
        })()`);
        if (ok) return true;
        await sleep(250);
    }
    return false;
};
await waitWebview();
await sleep(2000);

// 挂钩 fetch，记录客人页面发出的请求
await guest(`(() => {
    window.__meloFetchLog = [];
    if (!window.__meloFetchPatched) {
        window.__meloFetchPatched = true;
        const original = window.fetch.bind(window);
        window.fetch = (...args) => {
            try {
                window.__meloFetchLog.push({
                    url: String(args[0]),
                    body: args[1] && args[1].body ? String(args[1].body) : null,
                    method: (args[1] && args[1].method) || 'GET',
                });
            } catch (error) { /* 记录失败不影响请求 */ }
            return original(...args);
        };
    }
    return true;
})()`);

const before = await guest(`JSON.stringify({hash: location.hash, log: window.__meloFetchLog.length})`);

// 在画面中间右键
await call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 760, y: 500, button: "none", pointerType: "mouse" });
await sleep(120);
await call("Input.dispatchMouseEvent", { type: "mousePressed", x: 760, y: 500, button: "right", clickCount: 1, pointerType: "mouse" });
await sleep(80);
await call("Input.dispatchMouseEvent", { type: "mouseReleased", x: 760, y: 500, button: "right", clickCount: 1, pointerType: "mouse" });
await sleep(1200);

const log = await guest(`JSON.stringify(window.__meloFetchLog)`);
const modeAfter = await evalHost(`!!document.querySelector('.folia-mode')`);

ws.close();
console.log(JSON.stringify({ before: JSON.parse(before), fetchLog: JSON.parse(log), modeAfter }, null, 2));