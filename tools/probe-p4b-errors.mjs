/**
 * @file tools/probe-p4b-errors.mjs
 * @description
 * 定向探针：给「连点 3 首 tx 歌」的每一次点击打时间戳，并把主窗口控制台里
 * `reading 'code'` 一类的音源错误按时间戳归到具体那一次点击上。
 *
 * 用来判断验收第 3 条：错误是 tx 点播链路引入的，还是播放页 / 歌词之类的既有噪声。
 *
 * 用法：`node tools/probe-p4b-errors.mjs`
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // 继续等
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
}

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        /** `{ at, text }` */
        this.errors = [];
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", (error) => reject(error), { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            const entry = message.id ? this.pending.get(message.id) : null;
            if (entry) {
                this.pending.delete(message.id);
                if (message.error) entry.reject(new Error(message.error.message));
                else entry.resolve(message.result);
                return;
            }
            if (message.method === "Runtime.consoleAPICalled") {
                const text = (message.params.args ?? [])
                    .map((arg) => arg.value ?? arg.description ?? "")
                    .join(" ");
                const level = message.params.type;
                if (level === "error" || /reading 'code'|音源错误/.test(text)) {
                    this.errors.push({ at: Date.now(), level, text: text.slice(0, 220) });
                }
            }
        });
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`${method} 超时`));
                }
            }, 60_000);
        });
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression, awaitPromise: true, returnByValue: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }
}

const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: typeof ad?.currentTime === "number" ? Number(ad.currentTime.toFixed(2)) : null,
        title: meta?.title ?? null,
        artist: meta?.artist ?? null,
    };
})()`;

const main = async () => {
    const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 60_000, "主窗口");
    const mainCdp = new Cdp(page.webSocketDebuggerUrl);
    await mainCdp.ready;
    await mainCdp.send("Runtime.enable");

    // 关掉可能开着的 MD 播放页（它会拉歌词，噪声会混进统计）
    await mainCdp.evaluate(`(() => { document.querySelector(".music-detail--container .close")?.click(); return true; })()`);

    if (!(await mainCdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await mainCdp.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1500);
        await mainCdp.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        await sleep(4000);
    }
    if (!(await mainCdp.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`))) {
        await mainCdp.evaluate(`(() => {
            [...document.querySelectorAll(".folia-mode--appearance-toggle")]
                .find((node) => (node.getAttribute("title") || "").startsWith("资料库"))?.click();
            return true;
        })()`);
    }

    const webview = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 120_000, "资料库");
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await sleep(4000);

    // 打开歌单（若在墙上）
    const entries = await lib.evaluate(`document.querySelectorAll("[data-library-entry]").length`);
    if (!entries) {
        await lib.evaluate(`(() => {
            const face = document.querySelector("[data-library-card] article.bravais-tile-face");
            face?.click();
            return Boolean(face);
        })()`);
        await sleep(7000);
    }
    console.log("[view entries]", await lib.evaluate(`document.querySelectorAll("[data-library-entry]").length`));

    const labels = await lib.evaluate(`[...document.querySelectorAll("[data-library-entry]")]
        .map((node) => {
            const face = node.querySelector("article.bravais-tile-face") ?? node;
            const rect = face.getBoundingClientRect();
            return { label: (face.getAttribute("aria-label") || "").trim(), top: rect.top, visible: rect.bottom > 0 && rect.top < innerHeight };
        })
        .filter((item) => item.label && item.visible)
        .slice(0, 3)`);
    console.log("[targets]", JSON.stringify(labels));

    for (const [index, target] of labels.entries()) {
        const clickedAt = Date.now();
        await lib.evaluate(`(() => {
            const face = [...document.querySelectorAll("article.bravais-tile-face")]
                .find((node) => (node.getAttribute("aria-label") || "").trim() === ${JSON.stringify(target.label)});
            face?.click();
            return Boolean(face);
        })()`);
        await sleep(1500);
        await lib.evaluate(`(() => { document.querySelector('[data-bravais-action="play"]')?.click(); return true; })()`);
        await sleep(6000);
        const state = await mainCdp.evaluate(MD_STATE);
        const errors = mainCdp.errors.filter((item) => item.at >= clickedAt);
        console.log(`[song ${index + 1}] ${target.label} ->`, JSON.stringify(state));
        console.log(`[song ${index + 1}] errors since click: ${errors.length}`);
        for (const item of errors) {
            console.log(`   +${item.at - clickedAt}ms`, item.text.slice(0, 160));
        }
    }

    // 再等 3 秒，看有没有「延迟」报错（歌词 / 下一首预取）
    const settleAt = Date.now();
    await sleep(3000);
    const tail = mainCdp.errors.filter((item) => item.at >= settleAt);
    console.log("[idle errors +3s]", tail.length, JSON.stringify(tail.slice(0, 6)));
    process.exit(0);
};

main().catch((error) => {
    console.error("[FAILED]", error?.stack ?? error);
    process.exit(1);
});