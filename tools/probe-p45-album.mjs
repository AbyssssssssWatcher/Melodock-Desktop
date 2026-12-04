/**
 * @file tools/probe-p45-album.mjs
 * @description 第 5 条需求：搜索结果里的专辑 → 专辑页曲目（承接已打开的搜索页）。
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
                this.logs.push(`${message.params.type}: ${(message.params.args ?? [])
                    .map((arg) => arg.value ?? arg.description ?? "")
                    .join(" ")
                    .slice(0, 300)}`);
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

const TABS = `(() => [...document.querySelectorAll(".search-kinds button.search-kind")]
    .map((node) => ({
        label: (node.querySelector(".search-kind-label")?.textContent || "").trim(),
        selected: node.getAttribute("aria-selected"),
    })))()`;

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
    await sleep(500);

    const stateOf = `(() => ({
        hash: location.hash,
        rows: document.querySelectorAll(".search-row").length,
        entries: document.querySelectorAll("[data-library-entry]").length,
        body: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 200),
    }))()`;
    log("[before]", JSON.stringify(await lib.evaluate(stateOf)));

    // 切到搜索结果自己的「专辑」分页（不是资料库五分类里的「专辑」页签）
    log("[kind tabs]", JSON.stringify(await lib.evaluate(TABS)));
    const switched = await lib.evaluate(`(() => {
        const tab = [...document.querySelectorAll(".search-kinds button.search-kind")]
            .find((node) => (node.querySelector(".search-kind-label")?.textContent || "").trim() === "专辑");
        if (!tab) return "no-tab";
        tab.click();
        return "clicked";
    })()`);
    log("[switch kind]", switched);

    let count = 0;
    for (let i = 0; i < 25; i += 1) {
        count = await lib.evaluate(`document.querySelectorAll("button.search-row").length`);
        if (count > 0) break;
        await sleep(1000);
    }
    log("[album row count]", count);
    log("[kind tabs after]", JSON.stringify(await lib.evaluate(TABS)));

    const clicked = await lib.evaluate(`(() => {
        const row = document.querySelector("button.search-row");
        if (!row) return "no-row";
        const label = (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 100);
        row.click();
        return label;
    })()`);
    log("[clicked album]", JSON.stringify(clicked));
    await sleep(7000);

    log("[after]", JSON.stringify(await lib.evaluate(stateOf)));
    log("[entries]", JSON.stringify(await lib.evaluate(`(() => [...document.querySelectorAll("[data-library-entry]")]
        .map((node) => (node.getAttribute("aria-label") || "").trim()).filter(Boolean).slice(0, 12))()`)));

    const result = await lib.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, "p45-4-album-tracks.png"), Buffer.from(result.data, "base64"));
    log(`[shot] ${path.join(OUT, "p45-4-album-tracks.png")}`);
    log("[logs]", JSON.stringify(lib.logs.slice(-6)));
    lib.close();
};

main().catch((error) => {
    console.error("[fail]", error);
    process.exitCode = 1;
});