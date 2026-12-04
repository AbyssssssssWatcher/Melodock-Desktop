/**
 * @file tools/window-ring-probe.cjs
 * @description 隔离实验：复刻主窗口的创建参数，量「窗口矩形 / 内容矩形 / 渲染视口」差值。
 *
 * 背景：用户报「拖拽边框调整时边框边界比显示内容大一圈」。运行中的主窗口实测
 * `outerWidth - innerWidth = 51 CSS px`（每边约 25），但新建空窗口是 0。
 * 本脚本按主窗口的参数建窗并加载真实页面，逐个去掉可疑参数，找出制造这圈边的那一个。
 *
 * 用法：npx electron tools/window-ring-probe.cjs --case=0 [--url=http://localhost:3000/main_window]
 *      结果追加到 `tools-out/w1-ring.jsonl`。
 */

const path = require("path");
const fs = require("fs");
const os = require("os");
const { app, BrowserWindow, screen } = require("electron");

app.setPath("userData", path.join(os.tmpdir(), `md-ring-probe-${process.pid}`));

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const exact = args.indexOf(name);
    if (exact >= 0 && args[exact + 1] !== undefined) return args[exact + 1];
    const prefixed = args.find((arg) => arg.startsWith(`${name}=`));
    return prefixed ? prefixed.slice(name.length + 1) : fallback;
};
const CASE_INDEX = Number(argOf("--case", "0"));
const PAGE_URL = argOf("--url", "http://localhost:3000/main_window");

const OUT_PATH = path.join(__dirname, "..", "tools-out", "w1-ring.jsonl");
const VIEWPORT_EXPR = "({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, outerWidth: window.outerWidth, outerHeight: window.outerHeight, dpr: window.devicePixelRatio })";

/** 主窗口当前的创建参数（见 src/main/window-manager/index.ts） */
const APP_BASE = {
    width: 1280,
    height: 800,
    minWidth: 1120,
    minHeight: 700,
    transparent: true,
    backgroundColor: "#00000000",
    frame: false,
    webPreferences: {
        nodeIntegration: true,
        nodeIntegrationInWorker: true,
        webSecurity: false,
        sandbox: false,
        webviewTag: true,
        backgroundThrottling: false,
    },
};

const CASES = [
    { name: "app-exact", options: {} },
    { name: "app-no-transparent", options: { transparent: false, backgroundColor: "#1b1b1b" } },
    { name: "app-no-webviewTag", options: { webPreferences: { ...APP_BASE.webPreferences, webviewTag: false } } },
    { name: "app-no-minSize", options: { minWidth: undefined, minHeight: undefined } },
    { name: "app-plain-page", options: {}, url: "http://127.0.0.1:9863/index.html" },
    /** 用户双击标题栏 / 点最大化再还原之后，窗口会不会多出一圈透明边 */
    { name: "app-maximize-restore", options: {}, action: "maximize-restore" },
    /** 刷歌动画那种「setResizable(false) + 连打 setBounds」之后 */
    { name: "app-bounds-anim", options: {}, action: "bounds-anim" },
];

const testCase = CASES[CASE_INDEX];

function record(payload) {
    fs.appendFileSync(OUT_PATH, `${JSON.stringify({ case: CASE_INDEX, page: testCase?.url ?? PAGE_URL, ...payload })}\n`, "utf8");
}

app.whenReady().then(async () => {
    if (!testCase) {
        record({ error: "bad case index" });
        app.exit(1);
        return;
    }

    const workArea = screen.getPrimaryDisplay().workArea;
    const options = {
        ...APP_BASE,
        ...testCase.options,
        x: workArea.x + 60,
        y: workArea.y + 120,
    };
    if (testCase.options.webPreferences) {
        options.webPreferences = testCase.options.webPreferences;
    }
    // "undefined" 覆盖不掉 Electron 的默认值，显式删除
    if ("minWidth" in testCase.options && testCase.options.minWidth === undefined) {
        delete options.minWidth;
        delete options.minHeight;
    }

    const win = new BrowserWindow(options);
    const url = testCase.url ?? PAGE_URL;

    await new Promise((resolve) => {
        win.webContents.once("did-finish-load", resolve);
        win.webContents.once("did-fail-load", resolve);
        win.loadURL(url).catch(() => resolve());
        setTimeout(resolve, 10000);
    });

    if (!win.isVisible()) {
        win.show();
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));

    // 复刻用户可能触发的窗口变形动作，看是否会产生"多一圈"的状态
    if (testCase.action === "maximize-restore") {
        win.maximize();
        await new Promise((resolve) => setTimeout(resolve, 600));
        win.unmaximize();
        await new Promise((resolve) => setTimeout(resolve, 600));
    } else if (testCase.action === "bounds-anim") {
        const start = win.getBounds();
        const wasResizable = win.isResizable();
        win.setResizable(false);
        for (let i = 0; i < 20; i += 1) {
            win.setBounds({ ...start, width: start.width - i * 4, height: start.height - i * 2 });
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setTimeout(resolve, 16));
        }
        win.setBounds(start);
        win.setResizable(wasResizable);
        await new Promise((resolve) => setTimeout(resolve, 600));
    }

    const viewport = await win.webContents.executeJavaScript(VIEWPORT_EXPR).catch((error) => ({ error: String(error) }));
    const bounds = win.getBounds();
    const content = win.getContentBounds();

    record({
        name: testCase.name,
        options: { transparent: options.transparent, frame: options.frame, minWidth: options.minWidth, webviewTag: options.webPreferences.webviewTag },
        bounds,
        content,
        viewport,
        delta: viewport && typeof viewport.innerWidth === "number"
            ? {
                outerMinusInnerWidth: viewport.outerWidth - viewport.innerWidth,
                outerMinusInnerHeight: viewport.outerHeight - viewport.innerHeight,
                boundsMinusInnerWidth: bounds.width - viewport.innerWidth,
                boundsMinusInnerHeight: bounds.height - viewport.innerHeight,
                boundsMinusContentWidth: bounds.width - content.width,
                boundsMinusContentHeight: bounds.height - content.height,
            }
            : null,
    });

    win.destroy();
    app.exit(0);
});
