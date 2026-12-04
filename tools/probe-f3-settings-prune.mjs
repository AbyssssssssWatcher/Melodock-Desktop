/**
 * @file probe-f3-settings-prune.mjs
 * @description
 * F-3 验收探针：宿主模式（`?melo=`）的设置页只留「还有用」的那几项。
 *
 * 做法：用一份纯静态服务托管构建产物（默认 `mf-desktop/res/folia`，可用 `FOLIA_DIST` 覆盖），
 * headless Edge + CDP 依次打开：
 *   0. 对照组（先跑，冷启动状态最干净）：不带 `?melo=` 正常启动 → 资料库侧栏齿轮进设置 →
 *      「连接与集成」仍然有 Navidrome 与舞台模式（证明只有宿主被隐藏，Folia 独立运行原样）。
 *   1. `?melo=settings&meloSubview=integration` → 服务整组（Navidrome / R2 同步 / 听歌上报）与
 *      舞台模式 / PlayerCap 必须 0 命中；「播放页透明背景」在，且能真的拨过去（localStorage 跟随）。
 *   2. `?melo=settings&meloSubview=storage` → 缓存歌曲整组 / 全部清空 / 歌词导出 / 自动扫描 0 命中；
 *      缓存详情只剩 `cacheLyrics` 一行；`importExportTitle`（备份与导入）仍在。
 *   3. 左侧导航：每个分组都有成员（空分组不该画），连接与集成 / 存储与备份仍在侧栏。
 *   4. `appearance / lyrics / playback` 三个分组页回归（其它设置项不受影响）。
 *
 * 用法：`node tools/probe-f3-settings-prune.mjs`
 * 产物：`tools-out/f3-prune/`（`0-plain-integration.png`、`1-integration.png`、`2-storage.png`、
 *       `3-nav.png`、`4-appearance.png`、`report.json`）
 */

import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';
import WebSocket from 'ws';

const DIST = process.env.FOLIA_DIST ?? join(process.cwd(), 'res', 'folia');
const OUT = join(process.cwd(), '..', 'tools-out', 'f3-prune');
const PORT = 8901;
const CDP_PORT = 9335;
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

    async evaluate(expression, after = 0) {
        if (after > 0) await new Promise(r => setTimeout(r, after));
        const result = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
        });
        if (result.exceptionDetails) {
            throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`);
        }
        return result.result?.value;
    }

    /** 轮询到表达式为真（React 渲染有先后，固定 sleep 会偶发读到半张页面）。 */
    async waitUntil(expression, timeoutMs = 20000, stepMs = 400) {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
            if (await this.evaluate(`Boolean(${expression})`)) return true;
            await new Promise(r => setTimeout(r, stepMs));
        }
        return false;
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

/** 读一个设置页：锚点 / 行 id / 侧栏分组 / 页头页签 / 关键文案命中。 */
const readPage = (labels) => `(() => {
    const text = document.body ? document.body.innerText : '';
    const uniq = list => Array.from(new Set(list));
    const anchors = uniq(Array.from(document.querySelectorAll('[data-settings-anchor]')).map(el => el.getAttribute('data-settings-anchor')));
    const rows = uniq(Array.from(document.querySelectorAll('[data-settings-row]')).map(el => el.getAttribute('data-settings-row')));
    const nav = document.querySelector('aside nav');
    const navGroups = nav ? Array.from(nav.querySelectorAll(':scope > div')).map(group => {
        const heading = group.querySelector(':scope > div');
        return {
            label: heading ? (heading.textContent || '').trim() : '',
            buttons: Array.from(group.querySelectorAll('button')).map(el => (el.textContent || '').trim()).filter(Boolean),
        };
    }) : [];
    const navItems = navGroups.flatMap(group => group.buttons);
    const headings = Array.from(document.querySelectorAll('header button')).map(el => (el.textContent || '').trim()).filter(Boolean);
    const wanted = ${JSON.stringify(labels)};
    return {
        surface: document.documentElement.dataset.meloSurface || null,
        anchors,
        rows,
        navGroups,
        navItems,
        headings,
        found: wanted.filter(label => text.includes(label)),
        textLength: text.length,
        rootChildren: document.querySelector('#root')?.children.length ?? 0,
    };
})()`;

const PANEL_READY = "document.documentElement.dataset.meloSurface === 'settings' && document.querySelectorAll('[data-settings-anchor]').length > 0";

const SETTINGS_GEAR = "document.querySelector('[data-bravais-seam-action=\"settings\"]') !== null";

const toggleRow = (rowId, storageKey) => `(() => {
    const row = document.querySelector('[data-settings-row="${rowId}"]');
    const sw = row ? row.querySelector('[role="switch"]') : null;
    const before = { checked: sw ? sw.getAttribute('aria-checked') : null, stored: localStorage.getItem('${storageKey}') };
    sw?.click();
    return { found: Boolean(row), clicked: Boolean(sw), before };
})()`;

const readToggle = (rowId, storageKey) => `(() => {
    const row = document.querySelector('[data-settings-row="${rowId}"]');
    const sw = row ? row.querySelector('[role="switch"]') : null;
    return { checked: sw ? sw.getAttribute('aria-checked') : null, stored: localStorage.getItem('${storageKey}') };
})()`;

/** 首启弹窗 / 版本更新 / 新手引导的收尾（只为非宿主对照组准备）。 */
const dismissOverlays = async (cdp, rounds = 6) => {
    const clicked = [];
    for (let i = 0; i < rounds; i += 1) {
        const step = await cdp.evaluate(`(() => {
            const button = Array.from(document.querySelectorAll('button'))
                .find(el => /^(下一步|Next|完成|Done|就这|That.?s it|跳过|Skip|知道了|Got it|开始使用|Get started|关闭|Close|稍后|Later)$/.test((el.textContent || '').trim()));
            if (!button) return null;
            const label = (button.textContent || '').trim();
            button.click();
            return label;
        })()`, 0);
        if (!step) break;
        clicked.push(step);
        await new Promise(r => setTimeout(r, 600));
    }
    return clicked;
};

const main = async () => {
    if (!existsSync(join(DIST, 'index.html'))) {
        throw new Error(`找不到构建产物：${DIST}（先 ELECTRON=true npx vite build --outDir dist-final 再同步 res/folia）`);
    }
    await mkdir(OUT, { recursive: true });
    console.log(`serving: ${DIST}`);

    const server = await startStaticServer();
    const userDataDir = join(os.tmpdir(), `mf-f3-edge-${Date.now()}`);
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
        // 首启体验标记成「装过、看过」，避免引导层压在面板上。
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
            source: `try {
                localStorage.setItem('folia_last_seen_guide_version', '0.7.28');
                localStorage.setItem('playback_entry_view_chosen', 'true');
                localStorage.setItem('library_suite_prompt_seen', 'true');
                localStorage.setItem('folia_last_seen_ponder_onboarding_version', '0.7.28');
                localStorage.setItem('library_suite', 'bravais');
            } catch (error) { /* 无所谓 */ }`,
        });

        const openHosted = async (subview) => {
            await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?melo=settings&meloSubview=${subview}` });
            return cdp.waitUntil(PANEL_READY, 30000);
        };

        const report = { dist: DIST };

        /* 0) 对照组：非宿主（Folia 独立运行）—— 先跑，冷启动状态最干净。 */
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
        await cdp.waitUntil("document.querySelector('#root') && document.querySelector('#root').children.length > 0", 30000);
        // 资料库那排工具格（搜索 / 设置 / 队列 / ⋯）要等首页脚本跑完才出现。
        const gearVisible = await cdp.waitUntil(SETTINGS_GEAR, 45000);
        await dismissOverlays(cdp);
        const gearVisibleAfterOverlays = gearVisible || await cdp.waitUntil(SETTINGS_GEAR, 15000);
        report.plain = { gearVisible: gearVisibleAfterOverlays, opened: await cdp.evaluate(`(() => {
            const gear = document.querySelector('[data-bravais-seam-action="settings"]');
            gear?.click();
            return { clicked: Boolean(gear), label: gear ? (gear.getAttribute('aria-label') || '').trim() : null };
        })()`, 0) };
        await cdp.waitUntil("document.querySelector('aside nav')", 20000);
        await dismissOverlays(cdp);
        report.plainNavClick = await cdp.evaluate(`(() => {
            const item = Array.from(document.querySelectorAll('aside button'))
                .find(el => /^(连接与集成|Connections|Integration)$/.test((el.textContent || '').trim()));
            item?.click();
            return item ? (item.textContent || '').trim() : null;
        })()`, 0);
        await cdp.waitUntil("document.querySelectorAll('[data-settings-anchor]').length > 0", 20000);
        await dismissOverlays(cdp);
        await cdp.evaluate(`(() => {
            const item = Array.from(document.querySelectorAll('aside button'))
                .find(el => /^(连接与集成|Connections|Integration)$/.test((el.textContent || '').trim()));
            item?.click();
            return true;
        })()`, 0);
        await new Promise(r => setTimeout(r, 1200));
        report.plainIntegration = await cdp.evaluate(readPage([
            '连接Navidrome', 'Connect Navidrome',
            '同步服务', 'Sync Server',
            '上报播放记录(仅网易云)', 'Report plays (NetEase only)',
            '舞台模式', 'Stage Mode', 'PlayerCap',
            '播放页透明背景', 'Transparent player background',
        ]));
        await cdp.screenshot(join(OUT, '0-plain-integration.png'));

        /* 1) 连接与集成（宿主） */
        report.integrationReady = await openHosted('integration');
        report.integration = await cdp.evaluate(readPage([
            '连接与集成', 'Connections',
            '播放页透明背景', 'Transparent player background',
            '直播与舞台', 'Streaming & stage',
            '服务', 'Services',
            '连接Navidrome', 'Connect Navidrome', 'R2', '同步服务', 'Sync Server',
            '上报播放记录(仅网易云)', 'Report plays (NetEase only)',
            '舞台模式', 'Stage Mode', 'PlayerCap', 'Stage API',
        ]));
        report.integrationToggle = await cdp.evaluate(toggleRow('transparentPlayerBackground', 'transparent_player_background'));
        await new Promise(r => setTimeout(r, 900));
        report.integrationToggleAfter = await cdp.evaluate(readToggle('transparentPlayerBackground', 'transparent_player_background'));
        await cdp.screenshot(join(OUT, '1-integration.png'));

        /* 2) 存储与备份（宿主） */
        report.storageReady = await openHosted('storage');
        report.storage = await cdp.evaluate(readPage([
            '存储与备份', 'Storage & backup',
            '缓存歌曲', 'Cache Songs', '已缓存歌曲', 'Cached Songs',
            '缓存详情', 'Cache Details',
            '歌词', 'Lyrics',
            '全部清空', 'Clear All',
            '批量导出歌词', 'Batch export lyrics',
            '自动扫描已导入文件夹', 'Auto scan imported folders',
            '备份与导入', 'Backup & Import',
        ]));
        await cdp.screenshot(join(OUT, '2-storage.png'));
        await cdp.screenshot(join(OUT, '3-nav.png'));

        /* 3) 其它分组页回归（宿主） */
        for (const subview of ['appearance', 'lyrics', 'playback']) {
            report[`page_${subview}`] = { ready: await openHosted(subview) };
            report[`page_${subview}`].page = await cdp.evaluate(readPage([]));
            if (subview === 'appearance') await cdp.screenshot(join(OUT, '4-appearance.png'));
        }

        await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

        /* 断言（失败即非 0 退出，方便复核） */
        const problems = [];
        const expectTrue = (ok, message) => { if (!ok) problems.push(message); };

        const plainIntegration = report.plainIntegration;
        expectTrue(plainIntegration.found.includes('连接Navidrome') || plainIntegration.found.includes('Connect Navidrome'),
            `plain: 非宿主里应保留 Navidrome（found=${plainIntegration.found.join(',')}; gear=${report.plain?.opened?.clicked}, nav=${report.plainNavClick}）`);
        expectTrue(plainIntegration.found.includes('舞台模式') || plainIntegration.found.includes('Stage Mode'),
            `plain: 非宿主里应保留舞台模式（found=${plainIntegration.found.join(',')}）`);

        const integration = report.integration;
        expectTrue(report.integrationReady === true, 'integration: 面板没打开');
        expectTrue(integration.surface === 'settings', `integration: surface 应为 settings，实际 ${integration.surface}`);
        expectTrue(integration.anchors.includes('streaming'), `integration: 缺少 streaming 分组锚：${integration.anchors.join(',')}`);
        expectTrue(!integration.anchors.includes('services'), `integration: services 分组不该在宿主里出现（${integration.anchors.join(',')}）`);
        for (const banned of ['连接Navidrome', 'Connect Navidrome', 'R2', '同步服务', 'Sync Server', '上报播放记录(仅网易云)', 'Report plays (NetEase only)', '舞台模式', 'Stage Mode', 'PlayerCap', 'Stage API']) {
            expectTrue(!integration.found.includes(banned), `integration: 不该出现「${banned}」`);
        }
        expectTrue(integration.found.includes('播放页透明背景') || integration.found.includes('Transparent player background'),
            'integration: 缺少「播放页透明背景」');
        expectTrue(report.integrationToggle?.clicked === true, 'integration: 透明背景开关找不到 / 点不到');
        expectTrue(report.integrationToggleAfter?.stored === 'true' || report.integrationToggleAfter?.checked === 'true',
            `integration: 透明背景没拨开（stored=${report.integrationToggleAfter?.stored}, checked=${report.integrationToggleAfter?.checked}）`);

        const storage = report.storage;
        expectTrue(report.storageReady === true, 'storage: 面板没打开');
        expectTrue(!storage.anchors.includes('mediaCache'), `storage: mediaCache 分组不该出现（${storage.anchors.join(',')}）`);
        expectTrue(!storage.anchors.includes('localLibraryWatch'), `storage: localLibraryWatch 分组不该出现（${storage.anchors.join(',')}）`);
        expectTrue(storage.anchors.includes('cacheDetails'), `storage: 缺少 cacheDetails（${storage.anchors.join(',')}）`);
        expectTrue(storage.anchors.includes('importExportTitle'), `storage: 缺少备份与导入 importExportTitle（${storage.anchors.join(',')}）`);
        const cacheRows = storage.rows.filter(id => /^cache[A-Z]/.test(id));
        expectTrue(cacheRows.length === 1 && cacheRows[0] === 'cacheLyrics', `storage: 缓存行应只剩 cacheLyrics，实际 ${cacheRows.join(',')}`);
        for (const banned of ['缓存歌曲', 'Cache Songs', '已缓存歌曲', 'Cached Songs', '全部清空', 'Clear All', '批量导出歌词', 'Batch export lyrics', '自动扫描已导入文件夹', 'Auto scan imported folders']) {
            expectTrue(!storage.found.includes(banned), `storage: 不该出现「${banned}」`);
        }
        expectTrue(storage.found.includes('备份与导入') || storage.found.includes('Backup & Import'), 'storage: 缺少「备份与导入」');

        const navGroups = storage.navGroups.filter(group => group.label);
        expectTrue(navGroups.length > 0 && navGroups.every(group => group.buttons.length > 0),
            `nav: 有分组是空的（${JSON.stringify(storage.navGroups)}）`);
        expectTrue(storage.navItems.includes('连接与集成') || storage.navItems.includes('Connections'), `nav: 侧栏缺少「连接与集成」（${storage.navItems.join(',')}）`);
        expectTrue(storage.navItems.includes('存储与备份') || storage.navItems.includes('Storage & backup'), `nav: 侧栏缺少「存储与备份」（${storage.navItems.join(',')}）`);

        for (const subview of ['appearance', 'lyrics', 'playback']) {
            const page = report[`page_${subview}`];
            expectTrue(page?.ready === true && page.page?.anchors?.length > 0,
                `${subview}: 页面没渲染出分组（ready=${page?.ready}, surface=${page?.page?.surface}, anchors=${page?.page?.anchors?.length}）`);
        }

        report.problems = problems;
        await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

        console.log(JSON.stringify({
            plain: { gear: report.plain?.opened, found: plainIntegration.found, anchors: plainIntegration.anchors },
            integration: { surface: integration.surface, anchors: integration.anchors, found: integration.found, toggle: report.integrationToggleAfter },
            storage: { anchors: storage.anchors, cacheRows, found: storage.found },
            nav: storage.navGroups,
            others: Object.fromEntries(['appearance', 'lyrics', 'playback'].map(k => [k, report[`page_${k}`]?.page?.anchors?.length ?? 0])),
            problems,
        }, null, 2));

        if (problems.length) {
            process.exitCode = 1;
        }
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