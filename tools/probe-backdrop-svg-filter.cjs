/**
 * 探针：Electron 25（Chromium 114）是否真的渲染 `backdrop-filter: url(#svg-filter)`。
 *
 * 为什么不信 `CSS.supports()` / `getComputedStyle()`：
 * 两者只反映「语法合法」与「计算值保留」，Chromium 可以保留 `url(#id)`
 * 的计算值却在合成阶段完全忽略它。唯一可信的是像素。
 *
 * 判定方法（定量，不依赖肉眼）：
 *   背景画成**硬边竖条纹**（每 40px 一条，纯黑/纯白，无渐变无模糊）。
 *   对每一行，扫出「第一个亮度跳变」的 x 坐标（条纹边缘）。
 *   - 滤镜未生效 → 所有行的边缘都在 x=40，标准差 ≈ 0；
 *   - 位移滤镜生效 → 每行边缘被噪声顶到不同位置，标准差 >> 0。
 * 同时对 `blur(7px)` 做同样测量（模糊会把边缘梯度摊平，x 位置也会乱），
 * 因此额外记录「首跳变处的亮度跨度」：模糊后跨度小、位移后跨度不变。
 *
 * 状态：
 *   none        backdrop-filter: none
 *   blur        blur(7px) saturate(1.4)
 *   urlOnly     url(#glass)
 *   urlBlur     url(#glass) blur(7px) saturate(1.4)
 *
 * 用法：node_modules\.bin\electron tools/probe-backdrop-svg-filter.cjs
 */
const { app, BrowserWindow } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const OUT_DIR = path.resolve(process.cwd(), "tools-out");
mkdirSync(OUT_DIR, { recursive: true });

const RECT = { x: 40, y: 40, width: 320, height: 220 };

const PAGE = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #000; }
  /* 硬边竖条纹：每 40px 一条，完全无渐变 —— 任何位移都会让边缘偏离整 40 的倍数 */
  #bg {
    position: fixed; inset: 0;
    background: repeating-linear-gradient(90deg, #000 0 20px, #fff 20px 40px, #000 40px 60px, #ff2d55 60px 80px);
  }
  #probe {
    position: absolute; left: ${RECT.x}px; top: ${RECT.y}px;
    width: ${RECT.width}px; height: ${RECT.height}px;
    box-sizing: border-box;
    border: 0;
  }
</style></head>
<body>
  <div id="bg"></div>
  <div id="probe"></div>
  <svg width="0" height="0" style="position:absolute">
    <filter id="glass" x="0" y="0" width="100%" height="100%"
            filterUnits="objectBoundingBox" primitiveUnits="objectBoundingBox">
      <feTurbulence type="fractalNoise" baseFrequency="0.02 0.02" numOctaves="1" seed="7"
                    result="noise" />
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="0.06"
                         xChannelSelector="R" yChannelSelector="G" />
    </filter>
  </svg>
</body></html>`;

function toRgba(image) {
    const { width, height } = image.getSize();
    return { width, height, buf: image.toBitmap() };
}

/** 逐行找「首个亮度跳变」的 x，返回位置数组与跳变跨度数组 */
function scanEdges(bitmap) {
    const { width, height, buf } = bitmap;
    const stride = width * 4;
    const luma = (i) => (buf[i + 2] * 0.299 + buf[i + 1] * 0.587 + buf[i] * 0.114);
    const xs = [];
    const jumps = [];
    // 跳过最外 2 行/列，避开边界抗锯齿
    for (let y = 2; y < height - 2; y += 1) {
        const rowStart = y * stride;
        const base = luma(rowStart + 8);
        for (let x = 2; x < width - 2; x += 1) {
            const cur = luma(rowStart + x * 4);
            if (Math.abs(cur - base) > 60) {
                xs.push(x);
                jumps.push(Math.abs(cur - base));
                break;
            }
        }
    }
    return { xs, jumps };
}

function stddev(values) {
    if (!values.length) {
        return Number.NaN;
    }
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
}

async function measure(win) {
    const image = await win.webContents.capturePage(RECT);
    const bitmap = toRgba(image);
    const { xs, jumps } = scanEdges(bitmap);
    const meanJump = jumps.length ? jumps.reduce((s, v) => s + v, 0) / jumps.length : 0;
    return {
        bitmap,
        edgeXStdDev: Number(stddev(xs).toFixed(3)),
        edgeXMean: Number((xs.reduce((s, v) => s + v, 0) / (xs.length || 1)).toFixed(2)),
        meanJump: Number(meanJump.toFixed(1)),
        samples: xs.length,
    };
}

const SETTLE =
    "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 160))))";

async function applyState(win, css) {
    await win.webContents.insertCSS(css);
    await win.webContents.executeJavaScript(SETTLE);
}

const watchdog = setTimeout(() => {
    console.error("[probe] WATCHDOG: 超时退出");
    app.exit(2);
}, 60000);

app.whenReady().then(async () => {
    const win = new BrowserWindow({
        width: 800,
        height: 320,
        show: true,
        frame: false,
        webPreferences: { offscreen: false },
    });
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
    await win.webContents.executeJavaScript("new Promise((r) => setTimeout(r, 400))");

    const report = {
        electron: process.versions.electron,
        chromium: process.versions.chrome,
    };
    report.cssSupportsUrl = await win.webContents.executeJavaScript(
        `CSS.supports("backdrop-filter", "url(#glass) blur(7px) saturate(1.4)")`
    );

    /** 记录测量结果，并把当前区域截图落盘 */
    const states = {};
    const captureState = async (name) => {
        const measured = await measure(win);
        states[name] = measured;
        const img = await win.webContents.capturePage(RECT);
        writeFileSync(
            path.join(OUT_DIR, `glass-probe2-${name}.png`),
            img.toPNG()
        );
        report[name] = {
            edgeXStdDev: measured.edgeXStdDev,
            edgeXMean: measured.edgeXMean,
            meanJump: measured.meanJump,
            samples: measured.samples,
        };
        return measured;
    };

    await applyState(win, "#probe { backdrop-filter: none; -webkit-backdrop-filter: none; }");
    await captureState("none");

    await applyState(
        win,
        "#probe { backdrop-filter: blur(7px) saturate(1.4); -webkit-backdrop-filter: blur(7px) saturate(1.4); }"
    );
    await captureState("blur");

    await applyState(
        win,
        "#probe { backdrop-filter: url(#glass); -webkit-backdrop-filter: url(#glass); }"
    );
    await captureState("urlOnly");

    await applyState(
        win,
        `#probe {
            backdrop-filter: blur(7px) saturate(1.4);
            -webkit-backdrop-filter: blur(7px) saturate(1.4);
            backdrop-filter: url(#glass) blur(7px) saturate(1.4);
            -webkit-backdrop-filter: url(#glass) blur(7px) saturate(1.4);
        }`
    );
    report.computedBackdropFilter = await win.webContents.executeJavaScript(
        `getComputedStyle(document.getElementById("probe")).backdropFilter`
    );
    await captureState("urlBlur");

    /** 判定：位移会让「边缘位置」在行间跳动；模糊只让跳变坡度变缓、位置基本不动 */
    const vNone = states.none.edgeXStdDev;
    const vUrlOnly = states.urlOnly.edgeXStdDev;
    const vUrlBlur = states.urlBlur.edgeXStdDev;
    report.verdict = "NOT_SUPPORTED";
    report.reason = "url() 状态下边缘位置与无滤镜完全一致 ⇒ SVG 滤镜未参与 backdrop 渲染";
    if (vUrlOnly > 1.5 && vUrlOnly > vNone + 1.5) {
        report.verdict = "SUPPORTED";
        report.reason = `url() 单独使用时边缘在行间跳动（stdDev ${vNone} → ${vUrlOnly}）⇒ 位移滤镜真的生效`;
    } else if (states.urlBlur.meanJump < states.none.meanJump * 0.5) {
        report.verdict = "BLUR_ONLY";
        report.reason = "urlBlur 边缘被摊平 ⇒ url() 被忽略但 blur 保留（可接受的降级）";
    }

    console.log("[probe]", JSON.stringify(report, null, 2));
    writeFileSync(
        path.join(OUT_DIR, "glass-probe-report.json"),
        JSON.stringify(report, null, 2)
    );
    clearTimeout(watchdog);
    win.destroy();
    app.quit();
}).catch((err) => {
    console.error("[probe] FAILED", err);
    app.exit(1);
});