/**
 * @file tools/probe-fui1-drag-helper.mjs
 * @description
 * F-UI1 拖窗验证的小助手：CDP 只能派发「合成」鼠标事件，**无法**触发 Electron
 * 无边框窗口的原生拖动（`-webkit-app-region: drag` 走的是系统级拖拽循环）。
 * 所以把「进 F / 读窗口坐标 / 退 F」用 CDP 做，真正的按下-拖动-松开交给
 * `tools/probe-fui1-drag.ps1`（Win32 `SetCursorPos` + `mouse_event`）。
 *
 * 用法：
 *   node tools/probe-fui1-drag-helper.mjs enter   # 进 F 模式
 *   node tools/probe-fui1-drag-helper.mjs state   # 打印窗口左上角坐标与顶栏矩形
 *   node tools/probe-fui1-drag-helper.mjs exit    # 退出 F 模式
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const evaluate = async (expression) => {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = list.find((item) => item.url.includes("main_window"));
    if (!page?.webSocketDebuggerUrl) {
        throw new Error("找不到主窗口 target");
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolvePromise, reject) => {
        ws.addEventListener("open", () => resolvePromise(), { once: true });
        ws.addEventListener("error", (error) => reject(error), { once: true });
    });
    const result = await new Promise((resolvePromise, reject) => {
        const id = 1;
        ws.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            if (message.id !== id) {
                return;
            }
            if (message.error) {
                reject(new Error(message.error.message));
                return;
            }
            resolvePromise(message.result);
        });
        ws.send(
            JSON.stringify({
                id,
                method: "Runtime.evaluate",
                params: { expression, awaitPromise: true, returnByValue: true },
            }),
        );
    });
    ws.close();
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
};

const command = process.argv[2] ?? "state";

const main = async () => {
    if (command === "enter") {
        if (!(await evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
            await evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        }
        for (let i = 0; i < 60; i += 1) {
            if (await evaluate(`Boolean(document.querySelector(".folia-mode"))`)) {
                break;
            }
            await sleep(500);
        }
        await sleep(2500);
    }
    if (command === "exit") {
        await evaluate(
            `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`,
        );
        await sleep(800);
    }
    const state = await evaluate(`(() => {
        const top = document.querySelector(".folia-mode--top");
        const rect = top ? top.getBoundingClientRect() : null;
        return {
            screenX: window.screenX,
            screenY: window.screenY,
            outerWidth: window.outerWidth,
            outerHeight: window.outerHeight,
            devicePixelRatio: window.devicePixelRatio,
            foliaMode: Boolean(document.querySelector(".folia-mode")),
            topRect: rect && {
                left: Math.round(rect.left),
                top: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
            },
        };
    })()`);
    console.log(JSON.stringify({ command, ...state }));
};

main().catch((error) => {
    console.error("HELPER_FAILED:", error);
    process.exit(1);
});