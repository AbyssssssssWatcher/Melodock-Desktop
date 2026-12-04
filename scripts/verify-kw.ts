/**
 * @file 验证酷我适配器（真实网络）
 * @description
 * 运行：`npx tsx scripts/verify-kw.ts`
 *
 * 用**真实适配器**（`kwAdapter`，走 `platformRequest`）跑三个真实歌单，
 * 逐条打印「声明 total vs 实拿 songCount」，作为 R4 验收 1 的凭证。
 *
 * 三个 id 是产品/组长给的真实样本；如果哪天接口挂了，这里会直接红，
 * 比在 UI 上点更早发现问题。
 */

import { configurePlatformHttp } from "../src/shared/platform-http/main/index";
import { kwAdapter } from "../src/shared/platform-adapter/main/adapters/kw";

// 本机/CI 可能带 HTTP_PROXY 环境变量，axios 会照着走代理从而请求失败（T07 的 N11 坑）。
// 脚本里显式关掉，保证「能不能取到」只取决于接口本身。生产环境由设置页决定代理。
configurePlatformHttp({ proxy: false });

/** 验收样本（pid → 期望实拿数） */
const CASES: Array<{ pid: string; name: string; expect: number }> = [
    { pid: "2358858706", name: "那些评论999+的华语歌", expect: 45 },
    { pid: "3662072012", name: "爱要怎么说出口", expect: 240 },
    { pid: "2780723818", name: "泳池派对 · 夏日清凉小调", expect: 16 },
];

async function main(): Promise<void> {
    let failed = 0;
    for (const item of CASES) {
        try {
            const sheet = await kwAdapter.getSheetDetail(item.pid);
            const ok = sheet.declaredTotal === item.expect && sheet.songCount === item.expect;
            if (!ok) {
                failed += 1;
            }
            console.log(
                `${ok ? "✓" : "✗"} kw/${item.pid} 声称=${sheet.declaredTotal} 实拿=${sheet.songCount} 期望=${item.expect} 「${sheet.title}」`,
            );
        } catch (error) {
            failed += 1;
            console.log(
                `✗ kw/${item.pid} 失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    console.log(failed === 0 ? "\n全部通过" : `\n有 ${failed} 条不通过`);
    if (failed > 0) {
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
