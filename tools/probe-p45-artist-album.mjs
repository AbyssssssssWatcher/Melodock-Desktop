/**
 * @file tools/probe-p45-artist-album.mjs
 * @description 第 5 条需求的歌手页 / 专辑页专项探针（在已打开的资料库 webview 上跑）。
 */

import fs from "node:fs";
import path from "node:path";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log(...args);

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // ignore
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
        this.logs = [];
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", (error) => reject(error), { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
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
                this.logs.push(`${message.params.type}: ${text.slice(0, 300)}`);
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
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    log(`[shot] ${file}`);
    return file;
}

const BODY_TEXT = `(document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 400)`;
const ROWS = `(() => [...document.querySelectorAll(".search-row")].map((row) => ({
    text: (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 120),
    buttons: [...row.querySelectorAll("button")].map((button) => ({
        text: (button.innerText || "").trim(),
        title: button.getAttribute("title") || "",
        disabled: button.disabled,
    })),
})))()`;
const LAYERS = `(() => ({
    hash: location.hash,
    path: location.href.slice(-120),
    layers: [...document.querySelectorAll("[data-bravais-layer], [data-bravais-stage], [class*='collection-layer'], [class*='search']")].length,
    classes: [...document.querySelectorAll("#root > div")].map((node) => node.className).slice(0, 6),
    headings: [...document.querySelectorAll("h1,h2,h3,[data-collection-title]")].map((node) => (node.innerText || "").trim()).filter(Boolean).slice(0, 6),
}))()`;

const main = async () => {
    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        30_000,
        "资料库 webview",
    );
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");
    await sleep(800);

    log("[state]", JSON.stringify(await lib.evaluate(LAYERS)));

    // 打开搜索
    await lib.evaluate(`(() => { location.hash = ""; return true; })()`);
    await sleep(1200);
    const opened = await lib.evaluate(`(() => {
        const tool = document.querySelector('[data-bravais-seam-action="search"]');
        if (!tool) return "no-tool";
        tool.click();
        return "clicked";
    })()`);
    log("[open search]", opened);
    await sleep(1000);
    await lib.evaluate(`(() => {
        const input = document.querySelector('input[name="bravais-search"]');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "周杰伦");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.form?.requestSubmit();
        return true;
    })()`);
    for (let i = 0; i < 25; i += 1) {
        await sleep(1000);
        if ((await lib.evaluate(`document.querySelectorAll(".search-row").length`)) > 0) break;
    }
    log("[rows]", JSON.stringify((await lib.evaluate(ROWS)).slice(0, 2)));
    await shot(lib, "p45-2a-search-again.png");

    // 点歌手
    const artistClicked = await lib.evaluate(`(() => {
        const rows = [...document.querySelectorAll(".search-row")];
        for (const row of rows) {
            const target = [...row.querySelectorAll("button")]
                .find((button) => !button.disabled && (button.innerText || "").trim() === "周杰伦");
            if (target) { target.click(); return "clicked"; }
        }
        return "not-found";
    })()`);
    log("[click artist]", artistClicked);
    await sleep(5000);
    log("[artist state]", JSON.stringify(await lib.evaluate(LAYERS)));
    log("[artist body]", JSON.stringify(await lib.evaluate(BODY_TEXT)));
    await shot(lib, "p45-2b-artist.png");
    log("[logs]", JSON.stringify(lib.logs.slice(-8)));

    // 返回搜索
    await lib.evaluate(`(() => { history.back(); return true; })()`);
    await sleep(3000);
    log("[back state]", JSON.stringify(await lib.evaluate(LAYERS)));

    // 切专辑页签
    await lib.evaluate(`(() => {
        const tab = [...document.querySelectorAll("[role='tab'], .search-tab, button")]
            .find((node) => /^\\s*0?2\\s*专辑/.test((node.innerText || "").trim()) || (node.innerText || "").trim() === "专辑");
        if (tab) tab.click();
        return true;
    })()`);
    await sleep(4000);
    log("[album rows]", JSON.stringify((await lib.evaluate(ROWS)).slice(0, 2)));

    // 点第一张专辑（整行是 button）
    const albumClicked = await lib.evaluate(`(() => {
        const row = document.querySelector("button.search-row");
        if (!row) return "no-row";
        row.click();
        return (row.innerText || "").replace(/\\s+/g, " ").slice(0, 80);
    })()`);
    log("[open album]", JSON.stringify(albumClicked));
    await sleep(6000);
    log("[album state]", JSON.stringify(await lib.evaluate(LAYERS)));
    log("[album body]", JSON.stringify(await lib.evaluate(BODY_TEXT)));
    log("[album entries]", await lib.evaluate(`document.querySelectorAll("[data-library-entry]").length`));
    await shot(lib, "p45-3-album-page.png");
    log("[logs2]", JSON.stringify(lib.logs.slice(-8)));

    lib.close();
};

main().catch((error) => {
    console.error("[fail]", error);
    process.exitCode = 1;
});