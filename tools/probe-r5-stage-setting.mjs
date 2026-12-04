/**
 * @file probe-r5-stage-setting.mjs
 * @description
 * R5 验收探针：确认「宿主模式（`?melo=`）的设置面板里没有『舞台模式』这一项」，
 * 且非宿主（Folia 独立运行）仍然保留它。
 *
 * 做法：
 *   1. 用一份纯静态服务托管构建产物（默认 `folia-src/dist-final`，可用 `FOLIA_DIST` 指定，
 *      验收时指向 `mf-desktop/res/folia`）。同源 `http://127.0.0.1` + 没有 `window.electron`，
 *      与 MeloDock webview 里的运行时一致。
 *   2. headless Edge + CDP 打开
 *      `/?melo=settings&meloSubview=integration` —— `melo/boot.ts` 会把设置面板直接开到
 *      「连接与集成」页，抓正文断言「舞台模式 / Stage Mode」0 命中，截图。
 *   3. 对照组：不带 `melo` 参数正常启动 → 关掉首启弹窗 → 齿轮进设置 → 「连接与集成」，
 *      断言「舞台模式」仍然在（证明只有宿主模式被藏掉）。
 *
 * 用法：
 *   node tools/probe-r5-stage-setting.mjs
 * 产物：`tools-out/r5-stage/`（`hosted-settings.png`、`plain-settings.png`、`report.json`）
 */

import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';
import WebSocket from 'ws';

/** Folia 构建产物目录：默认取同级仓库 `../../../folia-src/dist-final`，可用环境变量覆盖。 */
const DIST_CANDIDATES = [
    process.env.FOLIA_DIST,
    join(process.cwd(), '..', '..', '..', 'folia-src', 'dist-final'),
    join(process.cwd(), '..', '..', 'folia-src', 'dist-final'),
].filter(Boolean);
const DIST = DIST_CANDIDATES.find(dir => existsSync(join(dir, 'index.html'))) ?? DIST_CANDIDATES[0];
const OUT = join(process.cwd(), '..', 'tools-out', 'r5-stage');
const PORT = 8899;
const CDP_PORT = 9333;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.mp3': 'audio/mpeg',
    '.wasm': 'application/wasm',
};

/** 静态服务：SPA 回落 index.html，HTML 一律 no-store（与主进程那台服务同口径）。 */
const startStaticServer = () => new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
            let path = join(DIST, normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ''));
            if (!existsSync(path) || url.pathname === '/') {
                path = join(DIST, 'index.html');
            }
            const body = await readFile(path);
            const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
            res.end(body);
        } catch (error) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end(String(error));
        }
    });
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
});

/** 最小 CDP 客户端：一个 target、一条 WS，够本探针用。 */
class Cdp {
    constructor(ws) {
        this.ws = ws;
        this.id = 0;
        this.pending = new Map();
        ws.on('message', raw => {
            const msg = JSON.parse(raw.toString());
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(JSON.stringify(msg.error)));
                else resolve(msg.result);
            }
        });
    }

    send(method, params = {}) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    /** 在页面里求值，返回 JSON 结果；after > 0 时先等一会儿再取（等 React 渲染完）。 */
    async evaluate(expression, after = 0) {
        if (after > 0) await new Promise(r => setTimeout(r, after));
        const result = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
        });
        return result.result?.value;
    }

    async screenshot(file) {
        const shot = await this.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(file, Buffer.from(shot.data, 'base64'));
    }
}

const waitForCdp = async (deadlineMs = 20000) => {
    const started = Date.now();
    while (Date.now() - started < deadlineMs) {
        try {
            const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
            const list = await res.json();
            const page = list.find(t => t.type === 'page');
            if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
        } catch { /* 还没起来 */ }
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('CDP 没有起来');
};

/** 读取「连接与集成」页的关键状态（宿主 / 非宿主共用）。 */
const READ_INTEGRATION = `(() => {
    const text = document.body ? document.body.innerText : '';
    const leafTexts = Array.from(document.querySelectorAll('body *'))
        .filter(el => el.children.length === 0)
        .map(el => (el.textContent || '').trim())
        .filter(t => t && t.length <= 40);
    return {
        surface: document.documentElement.dataset.meloSurface || null,
        stageModeHits: ['舞台模式', 'Stage Mode'].filter(k => text.includes(k)),
        stageSourceHits: ['舞台数据来源', 'Stage source'].filter(k => text.includes(k)),
        hasStageApiLabel: text.includes('Stage API'),
        streamingGroup: ['直播与舞台', 'Streaming & Stage'].filter(k => text.includes(k)),
        toggles: document.querySelectorAll('[role="switch"], input[type="checkbox"], button[aria-checked]').length,
        textLength: text.length,
        leafTexts,
    };
})()`;

const main = async () => {
    if (!existsSync(join(DIST, 'index.html'))) {
        throw new Error(`找不到构建产物：${DIST}（先跑 ELECTRON=true npx vite build --outDir dist-final）`);
    }
    await mkdir(OUT, { recursive: true });
    console.log(`serving: ${DIST}`);

    const server = await startStaticServer();
    const userDataDir = join(os.tmpdir(), `mf-r5-edge-${Date.now()}`);
    const edge = spawn(EDGE, [
        '--headless=new',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--disable-gpu',
        '--window-size=1600,1000',
        '--hide-scrollbars',
        'about:blank',
    ], { stdio: 'ignore' });

    let ws;
    try {
        const wsUrl = await waitForCdp();
        ws = new WebSocket(wsUrl, { perMessageDeflate: false });
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });
        const cdp = new Cdp(ws);
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

        // 先把首启体验标记为「已完成」：版本更新 / 资料库界面二选一 / Ponder 引导这些弹窗会盖住
        // 非宿主对照组的面板（宿主模式本来就靠 `?melo=` 跳过它们，这里是为对照组准备的）。
        // `Page.addScriptToEvaluateOnNewDocument` 在页面脚本之前执行，等于「这台装过、看过了」。
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
            source: `try {
                localStorage.setItem('folia_last_seen_guide_version', '0.7.28');
                localStorage.setItem('playback_entry_view_chosen', 'true');
                localStorage.setItem('library_suite_prompt_seen', 'true');
                localStorage.setItem('folia_last_seen_ponder_onboarding_version', '0.7.28');
            } catch (error) { /* 无所谓 */ }`,
        });

        /* 1) 宿主模式：设置面板直接开在「连接与集成」 */
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?melo=settings&meloSubview=integration` });
        await new Promise(r => setTimeout(r, 6000));
        const hosted = await cdp.evaluate(READ_INTEGRATION);
        await cdp.screenshot(join(OUT, 'hosted-settings.png'));

        /* 2) 非宿主对照：正常启动 → 关首启弹窗 → 齿轮 → 连接与集成 */
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
        await new Promise(r => setTimeout(r, 6000));

        const plain = await cdp.evaluate(`(() => {
            const byText = pattern => Array.from(document.querySelectorAll('button'))
                .find(el => pattern.test((el.textContent || '').trim()));
            const closeUpdate = byText(/^(关闭|Close)$/);
            closeUpdate?.click();
            const gear = Array.from(document.querySelectorAll('button'))
                .find(el => /设置|Settings/.test((el.getAttribute('title') || '') + (el.getAttribute('aria-label') || '')));
            gear?.click();
            return {
                surface: document.documentElement.dataset.meloSurface || null,
                booted: Boolean(document.querySelector('#root')?.children.length),
                closedUpdate: Boolean(closeUpdate),
                clickedGear: Boolean(gear),
            };
        })()`, 0);
        await new Promise(r => setTimeout(r, 2500));

        const plainNav = await cdp.evaluate(`(() => {
            const item = Array.from(document.querySelectorAll('button, [role="tab"], a, li'))
                .find(el => /^(连接与集成|Integration)$/.test((el.textContent || '').trim()));
            item?.click();
            return { clicked: Boolean(item), label: item ? (item.textContent || '').trim() : null };
        })()`, 0);
        await new Promise(r => setTimeout(r, 2000));

        // 首启的「资料库用哪种界面」引导会挡住面板，逐页点「下一步」走完（不碰面板自己的关闭按钮）。
        const plainOnboarding = { dismissed: 0, steps: [] };
        for (let i = 0; i < 6; i += 1) {
            const step = await cdp.evaluate(`(() => {
                const button = Array.from(document.querySelectorAll('button'))
                    .find(el => /^(下一步|Next|完成|Done|就这|That.?s it|跳过|Skip|知道了|Got it|开始使用|Get started)$/.test((el.textContent || '').trim()));
                if (!button) return null;
                const label = (button.textContent || '').trim();
                button.click();
                return label;
            })()`, 0);
            if (!step) break;
            plainOnboarding.dismissed += 1;
            plainOnboarding.steps.push(step);
            await new Promise(r => setTimeout(r, 700));
        }

        // 引导走完后重新点一次导航，确保停在「连接与集成」。
        await cdp.evaluate(`(() => {
            const item = Array.from(document.querySelectorAll('button, [role="tab"], a, li'))
                .find(el => /^(连接与集成|Integration)$/.test((el.textContent || '').trim()));
            item?.click();
            return true;
        })()`, 0);
        await new Promise(r => setTimeout(r, 1500));

        const plainIntegration = await cdp.evaluate(READ_INTEGRATION);
        await cdp.screenshot(join(OUT, 'plain-settings.png'));

        const report = {
            dist: DIST,
            hostedUrl: `http://127.0.0.1:${PORT}/?melo=settings&meloSubview=integration`,
            hosted,
            plain,
            plainNav,
            plainOnboarding,
            plainIntegration,
        };
        await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
        console.log(JSON.stringify({
            dist: report.dist,
            hosted: { surface: hosted.surface, stageModeHits: hosted.stageModeHits, streamingGroup: hosted.streamingGroup },
            plain: { surface: plain.surface, clickedGear: plain.clickedGear, nav: plainNav.label, dismissed: plainOnboarding.dismissed },
            plainIntegration: { stageModeHits: plainIntegration.stageModeHits, toggles: plainIntegration.toggles },
        }, null, 2));
    } finally {
        try { ws?.close(); } catch { /* ignore */ }
        edge.kill();
        server.close();
    }
};

main().catch(error => {
    console.error('PROBE_FAILED:', error);
    process.exitCode = 1;
});