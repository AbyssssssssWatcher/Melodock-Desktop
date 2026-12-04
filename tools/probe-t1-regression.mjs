/**
 * @file tools/probe-t1-regression.mjs
 * @description
 * T1 验收的第 5 条「回归」：wy 的 daily / featured / liked / playlists、
 * kg 的 daily / liked / radio 各点一次能出内容。
 *
 * 做法：在 MD 首页逐个平台切筛选器，读四区（猜你喜欢 / 收藏歌单 / 私藏专辑 / 电台）
 * 的条目数与封面非空数；再读顶部「每日推荐」hero 卡是否有曲目（daily）。
 *
 * 适配器层的真网络回归由 `tools/probe-kg-wy-bugs.mts` 覆盖（同一次真调打印每类条数），
 * 这里只验证 **UI 渲染层**确实消费到了这些数据。
 *
 * 用法：`node tools/probe-t1-regression.mjs [--port 9222]`
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", reject, { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            const pending = message.id ? this.pending.get(message.id) : null;
            if (!pending) {
                return;
            }
            this.pending.delete(message.id);
            if (message.error) {
                pending.reject(new Error(message.error.message));
            } else {
                pending.resolve(message.result);
            }
        });
    }

    async send(method, params = {}) {
        await this.ready;
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.text);
        }
        return result.result?.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function waitForMainTarget(timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
            const page = list.find(
                (item) =>
                    item.type === "page" &&
                    typeof item.url === "string" &&
                    item.url.includes("/main_window"),
            );
            if (page?.webSocketDebuggerUrl) {
                return page;
            }
        } catch {
            // 应用还没起
        }
        await sleep(500);
    }
    throw new Error("等不到主窗口 target");
}

const readHome = `
    (() => {
        const sections = [...document.querySelectorAll('.account-cards--section')].map((section) => {
            const title = section.querySelector('.account-cards--title')?.textContent ?? '';
            const tiles = [...section.querySelectorAll('.song-tile')];
            const images = [...section.querySelectorAll('.song-tile img')];
            const cards = [...section.querySelectorAll('.components--albumlike-item-container')];
            return {
                title,
                songs: tiles.length,
                songCovers: images.filter((img) => {
                    const src = img.getAttribute('src') || '';
                    return src && !src.startsWith('data:');
                }).length,
                cards: cards.length,
                cardCovers: cards.filter((card) => (card.querySelector('img')?.getAttribute('src') || '').length > 0).length,
            };
        });
        const daily = [...document.querySelectorAll('.hero-card')].map((card) => ({
            title: card.querySelector('.hero-card--title, .hero-card--body')?.textContent?.slice(0, 40) ?? '',
            text: (card.innerText || '').replace(/\\s+/g, ' ').slice(0, 80),
        }));
        return { sections, hero: daily };
    })()
`;

const cdp = new Cdp((await waitForMainTarget()).webSocketDebuggerUrl);
const report = { stamp: STAMP, platforms: [] };

try {
    // 如果还停在 Folia 模式，先退出（Esc 与右上角按钮同效）
    const inFolia = await cdp.evaluate(`Boolean(document.querySelector('.folia-mode'))`);
    if (inFolia) {
        await cdp.evaluate(`document.querySelector('.folia-mode--exit')?.click()`);
        await sleep(1200);
    }
    await cdp.evaluate(`location.hash = "#/main/home"`);
    await sleep(1500);

    for (const platform of ["wy", "kg"]) {
        await cdp.evaluate(
            `document.querySelector('.platform-filter--item[data-platform="${platform}"]')?.click()`,
        );
        // 先等 chip 进入选中态，再等一档数据（切平台是异步取数，旧数据会先留在页面上）
        const chipDeadline = Date.now() + 15_000;
        while (Date.now() < chipDeadline) {
            const selected = await cdp.evaluate(
                `document.querySelector('.platform-filter--item[data-platform="${platform}"]')?.getAttribute('data-selected') === 'true'`,
            );
            if (selected) {
                break;
            }
            await sleep(300);
        }
        // 等该平台四区都有内容（最多 45s；首次切平台要真发请求）
        const deadline = Date.now() + 45_000;
        let snapshot = null;
        while (Date.now() < deadline) {
            snapshot = await cdp.evaluate(readHome);
            const filled = (snapshot?.sections ?? []).filter(
                (section) => section.songs > 0 || section.cards > 0,
            );
            if (filled.length >= 3) {
                break;
            }
            await sleep(1000);
        }
        // 再等一档：四区数据源的请求通常 1~3s，避免把上一平台残留的快照当成本平台结果
        await sleep(3000);
        snapshot = await cdp.evaluate(readHome);
        const selectedPlatform = await cdp.evaluate(
            `document.querySelector('.platform-filter--item[data-selected="true"]')?.getAttribute('data-platform') ?? null`,
        );
        report.platforms.push({ platform, selectedPlatform, ...snapshot });
    }

    console.log(JSON.stringify(report, null, 2));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, `t1-regression-${STAMP}.json`), JSON.stringify(report, null, 2));
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    console.error("[probe] FAILED", report.error);
    process.exitCode = 1;
} finally {
    cdp.close();
}