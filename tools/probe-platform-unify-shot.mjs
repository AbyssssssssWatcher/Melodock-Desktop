#!/usr/bin/env node
/**
 * @file tools/probe-platform-unify-shot.mjs
 * @description
 * 平台图标 / 筛选器统一（⑦⑧⑨）的验收截图脚本。
 *
 * 与 `cdp-shot.mjs` 的区别只有一点：**按 URL 关键字挑 target**。
 * 当前应用同时开着「主窗口（main_window）」和「皮肤设置（skin_window）」两个 page target，
 * `cdp-shot.mjs` 取的是列表里的第一个 —— 传 `--route` 会去改**皮肤窗口**的 hash，
 * 截图也截的是皮肤窗口（第一次跑就是这么翻车的）。
 *
 * 用法：
 *   node tools/probe-platform-unify-shot.mjs \
 *     --route "/main/home" --out tools-out/platform-unify/7-home.png --wait 3200
 *   node tools/probe-platform-unify-shot.mjs \
 *     --route "/main/home" --scroll 900 --out .../8-home-sheets.png
 *
 * 参数：
 * | 参数 | 说明 |
 * | --- | --- |
 * | `--port` | CDP 端口，默认 9222 |
 * | `--match` | target 的 url/title 关键字，默认 `main_window` |
 * | `--route` | 目标 hash 路由（`/main/home`），不传则不改路由 |
 * | `--scroll` | 截图前把 `#page-container` 滚到该像素（首页很长，卡片分区要滚才看得见） |
 * | `--eval` | 截图前额外执行的一段 JS（可用来选平台 / 点按钮） |
 * | `--wait` | 切路由 / 执行 eval 后等多久（毫秒），默认 2600 |
 * | `--out` | 截图路径（相对 `mf-desktop/`） |
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
    const args = {
        port: "9222",
        match: "main_window",
        route: "",
        scroll: "",
        eval: "",
        wait: "2600",
        out: "",
    };
    for (let i = 0; i < argv.length; i += 1) {
        const take = () => {
            i += 1;
            return argv[i] ?? "";
        };
        switch (argv[i]) {
            case "--port":
                args.port = take();
                break;
            case "--match":
                args.match = take();
                break;
            case "--route":
                args.route = take();
                break;
            case "--scroll":
                args.scroll = take();
                break;
            case "--eval":
                args.eval = take();
                break;
            case "--wait":
                args.wait = take();
                break;
            case "--out":
                args.out = take();
                break;
            default:
                break;
        }
    }
    return args;
}

/** 最小 CDP 客户端（request/response + 事件） */
class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.id = 0;
        this.pending = new Map();
        this.ready = new Promise((resolve, reject) => {
            this.ws.on("open", resolve);
            this.ws.on("error", reject);
        });
        this.ws.on("message", (raw) => {
            const msg = JSON.parse(raw.toString());
            const entry = this.pending.get(msg.id);
            if (!entry) {
                return;
            }
            this.pending.delete(msg.id);
            if (msg.error) {
                entry.reject(new Error(msg.error.message));
            } else {
                entry.resolve(msg.result);
            }
        });
    }

    send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = (this.id += 1);
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));

    const list = await (await fetch(`http://127.0.0.1:${args.port}/json/list`)).json();
    const target = list.find(
        (item) =>
            item.type === "page" && `${item.url}${item.title}`.includes(args.match),
    );
    if (!target) {
        throw new Error(
            `找不到 target（关键字 ${args.match}）：` +
                list.map((item) => `${item.type}:${item.url}`).join(", "),
        );
    }
    console.log(`[shot] target=${target.url}`);

    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    if (args.route) {
        const hash = args.route.startsWith("#") ? args.route : `#${args.route}`;
        await cdp.send("Runtime.evaluate", {
            expression: `(() => { location.hash = ${JSON.stringify(hash)}; return location.hash; })()`,
            returnByValue: true,
        });
        console.log(`[shot] 路由 → ${hash}`);
        await sleep(1200);
    }

    if (args.eval) {
        const res = await cdp.send("Runtime.evaluate", {
            expression: args.eval,
            returnByValue: true,
            awaitPromise: true,
        });
        console.log(`[shot] eval → ${JSON.stringify(res.result?.value ?? null)}`);
        await sleep(600);
    }

    /* 等 React 渲染 + 网络请求 */
    await sleep(Number(args.wait) || 2600);

    if (args.scroll) {
        await cdp.send("Runtime.evaluate", {
            expression: `(() => {
                // 首页不是 #page-container 滚动，而是 .home-view-container；两者都兜住
                const page =
                    document.querySelector("#page-container") ||
                    document.querySelector(".home-view-container");
                if (page) page.scrollTop = ${Number(args.scroll)};
                return page ? page.scrollTop : null;
            })()`,
            returnByValue: true,
        });
        await sleep(900);
    }

    const out = path.resolve(process.cwd(), args.out || `.shots/platform-unify-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(out), { recursive: true });

    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
    console.log(`[shot] 截图 → ${out}`);

    /* 顺带把当前页面里的关键 DOM 打出来，截图之外留一份可核对的文字证据 */
    const probe = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
            const rectOf = (sel) => {
                const node = document.querySelector(sel);
                if (!node) return null;
                const box = node.getBoundingClientRect();
                return { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) };
            };
            const filter = document.querySelector(".platform-filter");
            const parent = filter?.parentElement;
            const filterBox = filter?.getBoundingClientRect();
            const parentBox = parent?.getBoundingClientRect();
            return {
                route: location.hash,
                filterItems: document.querySelectorAll(".platform-filter--item").length,
                selected: [...document.querySelectorAll(".platform-filter--item")]
                    .filter((node) => node.getAttribute("data-selected") === "true")
                    .map((node) => node.getAttribute("data-platform")),
                /*
                 * 选中环：box-shadow 是唯一可信证据 —— 46px 图标上的 2px 白环
                 * 在整页截图里几乎看不清，靠肉眼核对会误判「没有选中态」。
                 */
                selectedRingShadows: [...document.querySelectorAll(".platform-filter--item[data-selected='true']")]
                    .map((node) => ({
                        platform: node.getAttribute("data-platform"),
                        shadow: getComputedStyle(node.querySelector(".platform-filter--tile"))
                            .boxShadow.split(",")[0],
                    })),
                coverBadges: document.querySelectorAll(".platform-cover-badge").length,
                coverBadgePlatforms: [...new Set(
                    [...document.querySelectorAll(".platform-cover-badge")]
                        .map((node) => node.getAttribute("data-platform")),
                )],
                /*
                 * 旧的自绘图标特征：内联 svg（viewBox 24）+ text 里画 ♪♫♬。
                 * 不能用 circle 判断 —— 原生 kugou-mark.svg 自己就画了圆环和 K，
                 * 那是**正常**的原生素材（第一次写成 circle 时误报了 30 个）。
                 */
                legacyDrawnIcons: document.querySelectorAll(".platform-icon svg text").length,
                filterCentered: filterBox && parentBox
                    ? {
                          leftGap: Math.round(filterBox.left - parentBox.left),
                          rightGap: Math.round(parentBox.right - filterBox.right),
                      }
                    : null,
                filterRect: rectOf(".platform-filter"),
            };
        })()`,
        returnByValue: true,
    });
    console.log(`[shot] dom → ${JSON.stringify(probe.result?.value, null, 2)}`);

    cdp.close();
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(1);
});