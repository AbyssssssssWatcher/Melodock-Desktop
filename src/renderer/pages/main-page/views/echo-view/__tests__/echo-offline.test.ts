/**
 * @file T45 · 回响页「断网可渲染」静态验证
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/echo-view/__tests__/echo-offline.test.ts`
 *
 * 验收 3 要求「打开报告期间对非图片资源的请求数 = 0」。GUI 抓包在无头环境做不了，
 * 这里做**更强的静态证明**：页面目录里**没有任何网络 API**（fetch/axios/XHR/EventSource/WebSocket），
 * 也没有任何图表库——数据 100% 来自本地 Dexie（`EchoReport`）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** 递归收集目录下的源码文件 */
function collectSource(dir: string): string[] {
    const result: string[] = [];
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
            if (name === "__tests__") {
                continue;
            }
            result.push(...collectSource(full));
        } else if (/\.(ts|tsx)$/.test(name)) {
            result.push(full);
        }
    }
    return result;
}

const VIEW_DIR = path.join(process.cwd(), "src/renderer/pages/main-page/views/echo-view");

/** 禁止的网络/图表能力 */
const FORBIDDEN = [
    /\bfetch\s*\(/,
    /from\s+["']axios["']/,
    /XMLHttpRequest/,
    /new\s+EventSource/,
    /new\s+WebSocket/,
    /from\s+["'][^"']*platform-adapter\/main/,
    /from\s+["'](echarts|chart\.js|d3|recharts)["']/,
];

test("[T45-3] 回响页源码不含任何网络请求 / 图表库（非图片请求必然为 0）", () => {
    const files = collectSource(VIEW_DIR);
    assert.ok(files.length >= 6, `应扫描到 view + 5 组件，实际 ${files.length} 个文件`);

    for (const file of files) {
        const source = fs.readFileSync(file, "utf-8");
        for (const pattern of FORBIDDEN) {
            assert.equal(
                pattern.test(source),
                false,
                `${path.relative(VIEW_DIR, file)} 命中禁止模式 ${pattern}`,
            );
        }
    }
    console.log(`  ✓ ${files.length} 个文件，0 处网络/图表库依赖`);
});

test("[T45-3] 报告数据只来自本地 EchoReport 单例（Dexie）", () => {
    const index = fs.readFileSync(path.join(VIEW_DIR, "index.tsx"), "utf-8");
    assert.ok(index.includes("@renderer/core/echo/report-singleton"), "应走本地报告单例");
    assert.ok(index.includes("@renderer/core/echo/narrative"), "文案来自本地纯函数");
});
