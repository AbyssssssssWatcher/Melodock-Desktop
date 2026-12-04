/**
 * @file tools/probe-fui1-entries.mjs
 * @description
 * F-UI1 附加核查：顶栏「资料库」「外观设置」两颗按钮删掉之后，这两块能力在
 * **Folia 页面自己**里还有没有入口（宿主不再提供入口时，用户在页面里能不能找到）。
 *
 * 判据（都在舞台 webview 里读）：
 * - 书库页：左侧竖排导航里有「设置」项；
 * - 播放页：右下侧边面板 / 设置里能出现「歌词样式」「背景」等字样。
 *
 * 用法：`node tools/probe-fui1-entries.mjs`
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const listTargets = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();

const connectHost = async () => {
    for (let i = 0; i < 60; i += 1) {
        const list = await listTargets();
        const page = list.find((item) => item.url.includes("main_window"));
        if (page?.webSocketDebuggerUrl) {
            const ws = new WebSocket(page.webSocketDebuggerUrl);
            await new Promise((resolvePromise, reject) => {
                ws.addEventListener("open", () => resolvePromise(), { once: true });
                ws.addEventListener("error", (error) => reject(error), { once: true });
            });
            let id = 0;
            const evaluate = (expression) =>
                new Promise((resolvePromise, reject) => {
                    const current = ++id;
                    const onMessage = (event) => {
                        const message = JSON.parse(event.data);
                        if (message.id !== current) {
                            return;
                        }
                        ws.removeEventListener("message", onMessage);
                        if (message.error) {
                            reject(new Error(message.error.message));
                            return;
                        }
                        if (message.result.exceptionDetails) {
                            reject(new Error(message.result.exceptionDetails.text));
                            return;
                        }
                        resolvePromise(message.result.result.value);
                    };
                    ws.addEventListener("message", onMessage);
                    ws.send(
                        JSON.stringify({
                            id: current,
                            method: "Runtime.evaluate",
                            params: { expression, awaitPromise: true, returnByValue: true },
                        }),
                    );
                });
            return { ws, evaluate };
        }
        await sleep(500);
    }
    throw new Error("等不到主窗口 target");
};

/** 在舞台 webview 里执行一段表达式（走宿主 `executeJavaScript`，避免等 guest target） */
const inStage = (host, code) =>
    host.evaluate(`(async () => {
        const view = document.querySelector(".folia-mode--stage webview");
        if (!view || typeof view.executeJavaScript !== "function") return { hasWebview: false };
        try {
            return { hasWebview: true, value: await view.executeJavaScript(${JSON.stringify(code)}, true) };
        } catch (error) {
            return { hasWebview: true, error: String(error) };
        }
    })()`);

const LIST_LABELS = `(() => {
    const labels = [];
    for (const el of document.querySelectorAll("button, a, [role='button']")) {
        const text = (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim();
        if (text) labels.push(text.slice(0, 18));
    }
    const body = document.body.innerText || "";
    return {
        hash: location.hash,
        labels: Array.from(new Set(labels)).slice(0, 60),
        hasSettingsWord: body.includes("设置"),
        hasVisualizerWord: body.includes("歌词样式") || body.includes("可视化") || body.includes("样式"),
    };
})()`;

const main = async () => {
    const host = await connectHost();
    if (!(await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await host.evaluate(
            `(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`,
        );
        for (let i = 0; i < 60; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`)) {
                break;
            }
            await sleep(500);
        }
        await sleep(3500);
    }

    const player = await inStage(host, LIST_LABELS);

    // 右键 → 书库页，再看书库页的导航
    await host.evaluate(
        `(() => { document.querySelector(".folia-mode--top")?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); return true; })()`,
    );
    await sleep(1600);
    const library = await inStage(host, LIST_LABELS);

    await host.ws.close();
    console.log(JSON.stringify({ player, library }, null, 2));
};

main().catch((error) => {
    console.error("PROBE_FAILED:", error);
    process.exit(1);
});