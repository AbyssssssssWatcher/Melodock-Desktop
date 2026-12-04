/**
 * @file tools/probe-folia-panel-fix-acceptance.mjs
 * @description F 模式两项修复的完整真机验收（含截图）：
 *  ① 播放页 4 项文案检测全 false（`等待外部输入` / `等待` / `STAGE` / `now-playing 服务`）
 *  ② 左上角返回按钮：指针在 120×120 热区来回 10 次仍保持显示；点击能进客人页面的路由
 *  ③ F 画面里右键 = 返回 MeloDock（退出 F 模式）
 *
 * 产物：`tools-out/panel-fix-*.png` + 终端 JSON
 */
import fs from "node:fs";
import { WebSocket } from "ws";

const PORT = Number(process.env.MELODOCK_DEBUG_PORT ?? 9222);
const OUT = "tools-out";
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const host = targets.find((t) => String(t.url).includes("main_window"));
if (!host) {
    console.error("找不到宿主页");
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
await call("Page.enable");

const evalHost = async (expr) => {
    const r = await call("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
};
const shot = async (name) => {
    const result = await call("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(result.data, "base64"));
};
const move = (x, y) =>
    call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", pointerType: "mouse" });
const press = async (x, y, button) => {
    await move(x, y);
    await sleep(90);
    await call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1, pointerType: "mouse" });
    await sleep(70);
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1, pointerType: "mouse" });
};

const isMode = () => evalHost(`!!document.querySelector('.folia-mode')`);
const enterMode = async () => {
    if (await isMode()) return "already";
    const clicked = await evalHost(`(() => {
        const btn = document.querySelector('.folia-entry-btn');
        if (!btn) return false;
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return true;
    })()`);
    if (!clicked) throw new Error("找不到 .folia-entry-btn");
    for (let i = 0; i < 100; i += 1) {
        const ok = await evalHost(`(() => { const wv = document.querySelector('.folia-mode webview'); return Boolean(wv && wv.getAttribute('src')); })()`);
        if (ok) break;
        await sleep(250);
    }
    await sleep(2600);
    return "entered";
};
const guest = (code) =>
    evalHost(`(async () => {
        const wv = document.querySelector('.folia-mode webview');
        if (!wv) return 'NO_WEBVIEW';
        return await wv.executeJavaScript(${JSON.stringify(code)}, true);
    })()`);
const readGuest = async (tag) => {
    const raw = await guest(`JSON.stringify((() => {
        const text = document.body.innerText.replace(/\\s+/g, ' ');
        const back = document.querySelector('[aria-label="返回主页"]');
        const rect = back ? back.getBoundingClientRect() : null;
        return {
            tag: ${JSON.stringify(tag)},
            hash: location.hash,
            text: text.slice(0, 140),
            hitEmpty: text.includes('等待外部输入'),
            hitWaiting: text.includes('等待'),
            hitStage: /STAGE/i.test(text),
            hitNpService: text.includes('now-playing 服务'),
            back: back ? {
                opacity: getComputedStyle(back).opacity,
                pointerEvents: getComputedStyle(back).pointerEvents,
                x: Math.round(rect.x),
                y: Math.round(rect.y),
            } : null,
        };
    })())`);
    return JSON.parse(raw);
};

const report = {};

// ---------- ① 文案 ----------
report.enter = await enterMode();
await shot("panel-fix-1-folia-player");
report.player = await readGuest("player-surface");
report.topBar = JSON.parse(await evalHost(`JSON.stringify((() => {
    const el = document.querySelector('.folia-mode--top');
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { left: Math.round(rect.left), height: Math.round(rect.height), region: cs.getPropertyValue('-webkit-app-region') };
})())`));

// ---------- ② 热区来回 10 次 ----------
const hover = [];
for (let i = 0; i < 10; i += 1) {
    const at = i % 2 === 0 ? [40, 60] : [80, 90];
    await move(at[0], at[1]);
    await sleep(90);
    const g = await readGuest(`hover-${i}`);
    hover.push({ i, at: at.join(","), opacity: g.back?.opacity ?? null, pointerEvents: g.back?.pointerEvents ?? null });
}
report.hover10 = hover;
await move(900, 24);
await sleep(260);
const barNow = await evalHost(`getComputedStyle(document.querySelector('.folia-mode--top')).opacity`);
await sleep(1600);
const barLater = await evalHost(`getComputedStyle(document.querySelector('.folia-mode--top')).opacity`);
report.topBarHover = { immediate: barNow, after1600ms: barLater };
await shot("panel-fix-2-back-button");

// ---------- ② 点击返回按钮 ----------
const beforeHash = await guest(`location.hash`);
await press(38, 44, "left");
await sleep(1800);
const afterHash = await guest(`location.hash`);
report.backClick = { before: beforeHash, after: afterHash, navigated: beforeHash !== afterHash };
await shot("panel-fix-3-after-back-click");

// 回到播放页：退出模式再进（新 webview 会按 open_player_on_launch 落回播放页）
await evalHost(`document.querySelector('.folia-mode')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
await sleep(700);
if (await isMode()) {
    // 兜底：直接点右上角退出
    await press(...await evalHost(`(() => { const r = document.querySelector('.folia-mode--exit').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`), "left");
    await sleep(700);
}
report.exitForRightClick = !(await isMode());
report.reEnter = await enterMode();
report.playerAgain = await readGuest("player-again");

// ---------- ③ 右键 = 返回 MeloDock ----------
await press(760, 500, "right");
await sleep(1600);
report.rightClick = { modeAfter: await isMode() };
await shot("panel-fix-4-after-right-click");

ws.close();
console.log(JSON.stringify(report, null, 2));