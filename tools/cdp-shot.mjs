#!/usr/bin/env node
/**
 * @file tools/cdp-shot.mjs
 * @description
 * 用 Chrome DevTools 协议接管 MeloDock 窗口：切路由 → 等待渲染 → 截图 → 收集控制台报错。
 *
 * 为什么要这个脚本：改完 UI 必须真的看一眼。光靠 tsc + 单测证明不了
 * 「歌手页的写真有没有糊」「简介折叠按钮点得动吗」「列表是不是空的」。
 *
 * ## 用法
 *
 * 1. 先带调试端口启动应用（另开一个终端）：
 *    ```bash
 *    MELODOCK_DEBUG_PORT=9222 npm run start
 *    ```
 * 2. 再跑本脚本：
 *    ```bash
 *    node tools/cdp-shot.mjs --route "/main/artist/tx/0025NhlN2yWrP4?name=周杰伦" --out .shots/artist.png
 *    ```
 *
 * ## 参数
 *
 * | 参数 | 说明 |
 * |---|---|
 * | `--port` | CDP 端口，默认 `9222` |
 * | `--route` | 目标 hash 路由，如 `/main/home`（不带 `#`） |
 * | `--out` | 截图保存路径，默认 `.shots/<时间戳>.png` |
 * | `--wait` | 切路由后等多久再截图（毫秒），默认 `2500` |
 * | `--width` / `--height` | 视口尺寸，默认不裁（截窗口当前大小） |
 * | `--errors` | 只打印控制台错误，不截图 |
 * | `--eval` | 截图前执行一段 JS（例如滚动到某个位置） |
 *
 * ## 退出码
 *
 * - `0`：截图成功
 * - `1`：连不上 / 找不到页面 target / 截图失败
 * - `2`：截图成功但**控制台有 error**（用于 CI 式校验）
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

function parseArgs(argv) {
    const args = {
        port: "9222",
        route: "",
        out: "",
        wait: "2500",
        width: "",
        height: "",
        errors: false,
        reload: false,
        eval: "",
        click: "",
        dblclick: "",
    };
    for (let i = 0; i < argv.length; i += 1) {
        const key = argv[i];
        const take = () => {
            i += 1;
            return argv[i] ?? "";
        };
        switch (key) {
            case "--port":
                args.port = take();
                break;
            case "--route":
                args.route = take();
                break;
            case "--out":
                args.out = take();
                break;
            case "--wait":
                args.wait = take();
                break;
            case "--width":
                args.width = take();
                break;
            case "--height":
                args.height = take();
                break;
            case "--errors":
                args.errors = true;
                break;
            case "--reload":
                args.reload = true;
                break;
            case "--eval":
                args.eval = take();
                break;
            case "--click":
                args.click = take();
                break;
            case "--dblclick":
                args.dblclick = take();
                break;
            default:
                break;
        }
    }
    return args;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询 `http://127.0.0.1:<port>/json/list` 直到拿到页面 target */
async function waitForTarget(port, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`);
            const list = await response.json();
            // 优先主窗口；electron 里 webview / devtools 也可能出现
            const pages = list.filter(
                    (item) =>
                        item.type === "page" &&
                        item.url &&
                        !item.url.startsWith("devtools://"),
                );
            /**
             * `main_window` 优先：皮肤设置窗口是独立 page target，
             * 「截主窗口」的脚本一旦拍到它，图是好的、内容是错的（排查过一次）。
             */
            const page =
                pages.find((item) => item.url.includes("main_window")) ?? pages[0] ?? null;
            if (page?.webSocketDebuggerUrl) {
                return page;
            }
            lastError = `target list 里没有可用的 page（共 ${list.length} 条）`;
        } catch (e) {
            lastError = e?.message ?? String(e);
        }
        await sleep(500);
    }
    throw new Error(
        `连不上 CDP 端口 ${port}。是否忘了带 MELODOCK_DEBUG_PORT 启动？\n最后错误：${lastError}`,
    );
}

/** 极薄的 CDP 客户端：只实现 request / 事件订阅 */
class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = new Map();
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", (e) => reject(e), { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            let msg;
            try {
                msg = JSON.parse(event.data);
            } catch {
                return;
            }
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) {
                    reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
                } else {
                    resolve(msg.result);
                }
                return;
            }
            if (msg.method) {
                const handlers = this.listeners.get(msg.method) ?? [];
                for (const handler of handlers) {
                    handler(msg.params);
                }
            }
        });
    }

    send(method, params = {}) {
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`${method} 超时`));
                }
            }, 30000);
        });
    }

    on(method, handler) {
        const handlers = this.listeners.get(method) ?? [];
        handlers.push(handler);
        this.listeners.set(method, handlers);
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

    /**
     * ⚠️ Git Bash（MSYS）会把 `/main/home` 这种以 `/` 开头的参数**当成绝对路径**，
     * 自动改写成 `D:/Program Files/.../main/home`，然后这个畸形 hash 落到路由兜底，
     * 页面显示「什么都没有呀~~~」—— 看起来像首页炸了，其实根本没进首页。
     *
     * 拿到的值不是以 `/` 或 `#` 开头，基本就是被改写了。这里直接报错，
     * 比让人对着空页面猜半天强。
     */
    if (args.route && !args.route.startsWith("/") && !args.route.startsWith("#")) {
        throw new Error(
            `--route 的值被 shell 改写了：${args.route}\n` +
                "Git Bash 会把以 / 开头的参数当路径转换。请加前缀重跑：\n" +
                `  MSYS_NO_PATHCONV=1 node tools/cdp-shot.mjs --route "/main/home"`,
        );
    }

    const target = await waitForTarget(args.port);
    console.log(`[cdp] 已连接：${target.url}`);

    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;

    const consoleErrors = [];

    cdp.on("Runtime.consoleAPICalled", (params) => {
        if (params.type !== "error" && params.type !== "warning") {
            return;
        }
        const text = (params.args ?? [])
            .map((arg) => arg.value ?? arg.description ?? arg.unserializableValue ?? "")
            .join(" ");
        const tag = params.type === "error" ? "ERROR" : "WARN";
        consoleErrors.push({ level: tag, text });
    });
    cdp.on("Runtime.exceptionThrown", (params) => {
        const detail = params.exceptionDetails;
        consoleErrors.push({
            level: "EXCEPTION",
            text: detail?.exception?.description ?? detail?.text ?? "未知异常",
        });
    });
    cdp.on("Log.entryAdded", (params) => {
        if (params.entry?.level === "error") {
            consoleErrors.push({ level: "LOG", text: params.entry.text });
        }
    });

    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Log.enable");

    if (args.width && args.height) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
            width: Number(args.width),
            height: Number(args.height),
            deviceScaleFactor: 1,
            mobile: false,
        });
    }

    if (args.route || args.reload) {
        // webpack 改完代码必须整页重载：React 崩溃后留下的报错遮罩（error overlay）
        // 是独立 DOM，SPA 内跳路由不会把它清掉，只有重新挂载整棵树才行。
        if (args.reload) {
            await cdp.send("Page.reload", { ignoreCache: false });
            await sleep(3000);
            console.log("[cdp] 已重载页面");
        }
        // HashRouter：改 hash 不会重载页面，React 会自己切
        const hash = args.route.startsWith("#") ? args.route : `#${args.route}`;
        await cdp.send("Runtime.evaluate", {
            expression: `(() => { location.hash = ${JSON.stringify(hash)}; return location.hash; })()`,
            returnByValue: true,
        });
        console.log(`[cdp] 路由 → ${hash}`);
    }

    // 等 React 渲染 + 网络请求
    await sleep(Number(args.wait) || 2500);

    /**
     * 真实鼠标点击（`Input.dispatchMouseEvent`）。
     *
     * 为什么不用 `element.click()`：合成事件 `isTrusted` 是 false，有些组件会忽略它；
     * 更关键的是它**不做命中测试** —— 元素被遮挡、`pointer-events: none`、坐标算错，
     * 它照样"点"成功，于是出现「脚本说点了、界面没反应」的假象，排查时会误判成产品 bug。
     * 这里走 CDP 的真实输入通道，并且在点击前先做一次 `elementFromPoint` 命中检查。
     */
    if (args.click) {
        const box = await cdp.send("Runtime.evaluate", {
            expression: `(() => {
                const want = ${JSON.stringify(args.click)};
                const isSelector = /^[.#[]/.test(want);
                const el = isSelector
                    ? document.querySelector(want)
                    : [...document.querySelectorAll("button,[role=button],a,li,div,span")]
                        .find((node) => node.textContent.trim() === want && node.children.length === 0);
                if (!el) return null;
                const rect = el.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                const hit = document.elementFromPoint(x, y);
                return {
                    x, y,
                    hitSelf: el === hit || el.contains(hit),
                    hitTag: hit ? hit.tagName : "",
                    hitCls: (hit && hit.className ? String(hit.className) : "").slice(0, 60),
                };
            })()`,
            returnByValue: true,
        });
        const target = box && box.result ? box.result.value : null;
        if (!target) {
            throw new Error(`--click 找不到文本为「${args.click}」的元素`);
        }
        if (!target.hitSelf) {
            console.warn(
                `[cdp] 警告：「${args.click}」中心点被 ${target.hitTag}.${target.hitCls} 遮挡，点击可能落空`,
            );
        }
        await cdp.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: target.x,
            y: target.y,
            button: "left",
            clickCount: 1,
        });
        await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: target.x,
            y: target.y,
            button: "left",
            clickCount: 1,
        });
        console.log(
            `[cdp] 点击「${args.click}」@ ${Math.round(target.x)},${Math.round(target.y)}`,
        );
        await sleep(700);
    }

    /**
     * 真实双击（`clickCount: 2`）。
     *
     * 音乐列表靠双击播放，用两次单击模拟不行 —— React 侧收到的是两个独立 click，
     * 不会合成 dblclick。这里让 CDP 一次发按下/抬起并把 `clickCount` 设为 2。
     */
    if (args.dblclick) {
        const box = await cdp.send("Runtime.evaluate", {
            expression: `(() => {
                const want = ${JSON.stringify(args.dblclick)};
                const el = [...document.querySelectorAll("div,span,a,li")]
                    .find((node) => node.textContent.trim() === want && node.children.length === 0);
                if (!el) return null;
                const row = el.closest("[role=row], tr, .music-list--row, li") || el;
                const rect = row.getBoundingClientRect();
                return { x: rect.left + Math.min(120, rect.width / 2), y: rect.top + rect.height / 2 };
            })()`,
            returnByValue: true,
        });
        const target = box && box.result ? box.result.value : null;
        if (!target) {
            throw new Error(`--dblclick 找不到文本为「${args.dblclick}」的元素`);
        }
        for (const type of ["mousePressed", "mouseReleased"]) {
            await cdp.send("Input.dispatchMouseEvent", {
                type,
                x: target.x,
                y: target.y,
                button: "left",
                clickCount: 2,
            });
        }
        console.log(
            `[cdp] 双击「${args.dblclick}」@ ${Math.round(target.x)},${Math.round(target.y)}`,
        );
        await sleep(900);
    }

    if (args.eval) {
        const result = await cdp.send("Runtime.evaluate", {
            expression: args.eval,
            returnByValue: true,
            awaitPromise: true,
        });
        console.log(`[cdp] eval → ${JSON.stringify(result?.result?.value ?? null)}`);
        await sleep(800);
    }

    if (!args.errors) {
        const shot = await cdp.send("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: false,
        });
        const outPath = args.out
            ? path.resolve(args.out)
            : path.resolve(".shots", `${Date.now()}.png`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
        console.log(`[cdp] 截图 → ${outPath}`);
    }

    if (consoleErrors.length) {
        console.log(`\n[cdp] 控制台有 ${consoleErrors.length} 条错误/警告：`);
        for (const item of consoleErrors.slice(0, 40)) {
            console.log(`  ${item.level}: ${item.text.slice(0, 400)}`);
        }
    } else {
        console.log("[cdp] 控制台干净（无 error / warning）");
    }

    cdp.close();

    // 有 error 时退 2，方便脚本里区分「截到了但有报错」和「根本没截到」
    const hasError = consoleErrors.some((item) => item.level !== "WARN");
    process.exit(hasError ? 2 : 0);
}

main().catch((e) => {
    console.error(`[cdp] 失败：${e?.message ?? e}`);
    process.exit(1);
});
