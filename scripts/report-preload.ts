/**
 * 预加载收益诊断（T08 报告第 2 项）。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/report-preload.ts
 * npx tsx scripts/report-preload.ts --script="C:/path/to/other.js" --songs=6
 * ```
 *
 * ## 为什么不做「切歌到出声的耗时」
 * 那需要真实音频解码（Electron 渲染进程），本环境跑不了。**不编数据。**
 * 这里给的是三个可复现的代理指标，足以判断"预加载到底有没有起作用"：
 *
 * | 指标 | 判读 |
 * | --- | --- |
 * | `preload.done / preempted / failed` | `done ≥ 1` 说明预热真的跑起来了 |
 * | **`fromCache` 命中率** | 显著 > 0 说明"预热过的歌被复用"，这是预加载的核心价值 |
 * | 单次取址 p50 / p90（ms） | p90 仍 > 2s 说明队列深度或触发时机要调 |
 *
 * ## 口径
 * 第一轮 = **冷启动**（无缓存，逐首取址，模拟"用户第一次播这首歌"）；
 * 第二轮 = **预热后**（先 `setPreloadQueue` 让预加载跑完，再取同一批歌，应全部命中缓存）。
 */
import fs from "node:fs";
import path from "node:path";
import { LxRuntime } from "../src/shared/lx-runtime/main/index";
import { isResolveSuccess } from "../src/shared/lx-runtime/main/script-types";

/** 默认脚本 */
const DEFAULT_SCRIPT_PATH =
    "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10/星海音乐源 v2.3.11(1).js";

/** 诊断用歌曲（都是真实可解析曲目） */
const SONGS: Array<{ platform: string; id: string; title: string; artist: string; duration: number }> = [
    { platform: "wy", id: "2615049429", title: "さよーならまたいつか！", artist: "明透", duration: 211 },
    { platform: "wy", id: "3368796065", title: "Little Bit", artist: "明透", duration: 200 },
    { platform: "wy", id: "1903149553", title: "夜に駆ける", artist: "YOASOBI", duration: 261 },
    { platform: "wy", id: "2004368978", title: "群青", artist: "YOASOBI", duration: 245 },
    { platform: "tx", id: "000MCGCE2vTNt8", title: "当世界年纪小", artist: "任素汐", duration: 292 },
];

/**
 * 取分位数。
 *
 * @param values 样本
 * @param percentile 0–1
 * @returns 分位值（空样本返回 0）
 */
function percentile(values: number[], percentileValue: number): number {
    if (values.length === 0) {
        return 0;
    }
    const sorted = [...values].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentileValue * sorted.length) - 1));
    return sorted[index];
}

/**
 * 解析参数。
 *
 * @returns 脚本路径与歌曲数上限
 */
function parseArgv(): { scriptPath: string; limit: number } {
    let scriptPath = DEFAULT_SCRIPT_PATH;
    let limit = SONGS.length;
    for (const arg of process.argv.slice(2)) {
        if (arg.startsWith("--script=")) {
            scriptPath = arg.slice("--script=".length).replace(/^"|"$/g, "");
        } else if (arg.startsWith("--songs=")) {
            const parsed = Number(arg.slice("--songs=".length));
            if (Number.isFinite(parsed) && parsed > 0) {
                limit = Math.min(SONGS.length, Math.floor(parsed));
            }
        }
    }
    return { scriptPath, limit };
}

/**
 * 入口。
 */
async function main(): Promise<void> {
    const { scriptPath, limit } = parseArgv();
    if (!fs.existsSync(scriptPath)) {
        console.error(`脚本不存在：${scriptPath}`);
        process.exitCode = 1;
        return;
    }

    const songs = SONGS.slice(0, limit);
    console.log("=".repeat(78));
    console.log("预加载收益诊断");
    console.log("=".repeat(78));

    const runtime = new LxRuntime({ proxy: false });
    const info = await runtime.registerScript({
        scriptId: "report",
        name: path.basename(scriptPath, path.extname(scriptPath)),
        code: fs.readFileSync(scriptPath, "utf-8"),
    });
    console.log(`脚本初始化：state=${info.state} sources=${info.sources.length}`);

    // ---- 第一轮：冷启动（逐首取址）----
    const coldDurations: number[] = [];
    let coldHits = 0;
    for (const song of songs) {
        const startedAt = Date.now();
        const result = await runtime
            .resolveMusicUrl({
                item: song,
                quality: "standard",
                crossPlatformResolve: true,
                skipCache: true, // 强制冷启动，避免上一轮污染
            })
            .catch(() => null);
        coldDurations.push(Date.now() - startedAt);
        if (result && isResolveSuccess(result) && result.fromCache) {
            coldHits += 1;
        }
    }

    // ---- 预热：模拟"边听边预热"----
    // 预加载队列长度默认 2（只覆盖下 1–2 首，ARCH §3.14.1），
    // 所以不能一次性把整张列表塞进去 —— 那只会预热前 2 首。
    // 正确姿势：逐首推进 currentIndex，每步等队列静默，等价于用户一首首听下去。
    for (let index = 0; index < songs.length - 1; index += 1) {
        runtime.setPreloadQueue(songs, index);
        for (let round = 0; round < 200; round += 1) {
            if (runtime.getPreloadQueue().getStats().pending === 0) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
    const preloadStats = runtime.getPreloadQueue().getStats();

    // ---- 第二轮：预热后取同一批歌 ----
    const warmDurations: number[] = [];
    let warmHits = 0;
    for (const song of songs) {
        const startedAt = Date.now();
        const result = await runtime
            .resolveMusicUrl({ item: song, quality: "standard", crossPlatformResolve: true })
            .catch(() => null);
        warmDurations.push(Date.now() - startedAt);
        if (result && isResolveSuccess(result) && result.fromCache) {
            warmHits += 1;
        }
    }

    console.log("");
    console.log("---- 指标 1：预加载计数 ----");
    console.log(
        `done=${preloadStats.done} preempted=${preloadStats.preempted} ` +
            `failed=${preloadStats.failed} aborted=${preloadStats.aborted} pending=${preloadStats.pending}`,
    );
    console.log("\n---- 指标 2：fromCache 命中率 ----");
    console.log(`冷启动命中=${coldHits}/${songs.length}（应接近 0，因为 skipCache=true）`);
    console.log(`预热后命中=${warmHits}/${songs.length}（越接近满分说明预加载越有效）`);
    console.log("\n---- 指标 3：单次取址耗时（ms）----");
    console.log(
        `冷启动 p50=${percentile(coldDurations, 0.5)} p90=${percentile(coldDurations, 0.9)} ` +
            `样本=[${coldDurations.join(",")}]`,
    );
    console.log(
        `预热后 p50=${percentile(warmDurations, 0.5)} p90=${percentile(warmDurations, 0.9)} ` +
            `样本=[${warmDurations.join(",")}]`,
    );
    console.log("\n判读：done ≥ 1 且预热后命中率显著 > 冷启动 → 预加载生效；" +
        "预热后 p90 仍 > 2000ms → 队列深度或触发时机需调。");

    runtime.dispose();
}

main().catch((error: unknown) => {
    console.error("诊断脚本异常：", error);
    process.exitCode = 1;
});
