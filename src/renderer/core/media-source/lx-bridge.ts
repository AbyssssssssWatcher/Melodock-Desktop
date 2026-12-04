/**
 * @file renderer/core/media-source/lx-bridge.ts
 * @description
 * 渲染进程 → 落雪运行时的**唯一适配点**（T08）。
 *
 * 所有对主进程的调用都收敛在这一个文件（取址 / 预加载两件套 / 重试前置失效 / 诊断），
 * 单测 mock 本文件即可，**不需要起 Electron**。T07 的通道名/结构若有变动，只改这里。
 *
 * ## 两个结构化异常必须分流（不能混进"取不到地址"）
 * | 异常 | 含义 | 处置 |
 * | --- | --- | --- |
 * | `WJ-1014`（`LxStructuredError`） | `musicInfo` 字段缺失 = **mapper/调用方 bug** | **重抛**给上层。不写失败记录、不重试、不换源 —— 用户不该看到"取不到地址"这种假象 |
 * | `WJ-1015`（`LxPreemptedError`） | 被用户主动取址抢占（预加载让位，D-30） | **静默**：不写失败记录、不 Toast、不计熔断 |
 *
 * 另外 `WJ-1013`（全部尝试失败）是**正常业务失败**，走 `ok:false` + `attempts`，
 * 不是异常，不需要在这里分流。
 */
import LxRuntime from "@shared/lx-runtime/renderer";
import type { LxResolveResult } from "@shared/lx-runtime/main/script-types";
import { localPluginName } from "@/common/constant";
import {
    MediaSourceInputError,
    MediaSourcePreempted,
    WJ_ERROR_INPUT_MISSING,
    WJ_ERROR_PREEMPTED,
} from "./lx-bridge-errors";

/**
 * 从任意异常里取错误码（IPC 抛错时 electron 会把 code 塞在 message 里）。
 *
 * @param error 异常
 * @returns 错误码字符串（取不到返回空串）
 */
function pickErrorCode(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    const match = /(WJ-10\d\d)/.exec(message);
    return match ? match[1] : "";
}

/**
 * 取播放地址（调主进程编排）。
 *
 * @param item 歌曲
 * @param mfQuality 用户选择的四档
 * @param options 附加选项（重试时 `skipCache: true`）
 * @returns 主进程的判别联合结果
 * @throws MediaSourceInputError（WJ-1014，mapper bug）
 * @throws MediaSourcePreempted（WJ-1015，被抢占）
 */
export async function resolveMusicUrl(
    item: IMusic.IMusicItem,
    mfQuality: IMusic.IQualityKey,
    options: {
        skipCache?: boolean;
        exactNative?: string;
        probeMode?: boolean;
        crossSourceQuality?: boolean;
        preferredSourceId?: string;
        /** 整首取址总预算（毫秒；普通 12s / 刷歌 6s） */
        budgetMs?: number;
        /**
         * 取址用途（T7 / 计划 §3.7-O）。
         *
         * **普通用户播放 / 切歌 / 显式重试不传**（= 按「用户主动」处理，命中跨平台负缓存时
         * 由编排队 `forget` 后强制真搜索，不会被 60s 负缓存秒杀）。
         * 只有后台预加载才传 `"preload"`；且绝大多数预加载由主进程 `preload-queue.ts`
         * 自行标记 `purpose:"preload"`，渲染层一般**无需**显式传。
         */
        purpose?: "preload";
    } = {},
): Promise<LxResolveResult> {
    try {
        const result = (await LxRuntime.resolveMusicUrl({
            item: {
                platform: item.platform,
                id: item.id,
                title: item.title,
                artist: item.artist,
                album: item.album,
                duration: item.duration,
            },
            quality: mfQuality,
            whenQualityMissing: "lower",
            /**
             * 指定档位时**禁止跨平台兜底**。
             *
             * 用户点「母带」是想听这首歌的母带，不是想听「另一首同名歌」。
             * 跨平台要重新搜 id 再按歌名/歌手模糊匹配，实测会把陈奕迅的
             * 《慢慢喜欢你》换成莫文蔚那版 —— 这种「静默换歌」比取不到更糟。
             */
            crossPlatformResolve: options.exactNative ? false : true,
            skipCache: options.skipCache,
            exactNative: options.exactNative,
            probeMode: options.probeMode,
            crossSourceQuality: options.crossSourceQuality,
            preferredSourceId: options.preferredSourceId,
            budgetMs: options.budgetMs,
            /** T7：透传取址用途（普通播放不传 = 用户主动；预加载显式 `"preload"`） */
            purpose: options.purpose,
        })) as LxResolveResult;
        return result;
    } catch (error) {
        const code = pickErrorCode(error);
        if (code === WJ_ERROR_INPUT_MISSING) {
            // mapper bug：显性化，让开发期立刻发现
            throw new MediaSourceInputError(error instanceof Error ? error.message : String(error));
        }
        if (code === WJ_ERROR_PREEMPTED) {
            throw new MediaSourcePreempted();
        }
        throw error;
    }
}

/**
 * 设置预加载目标队列。
 *
 * @param items 播放队列（只用前几首，主进程自己按 size 截取）
 * @param currentIndex 当前播放下标
 */
export async function setPreloadQueue(
    items: IMusic.IMusicItem[],
    currentIndex: number,
): Promise<void> {
    /**
     * ## 本地歌**必须置 `null` 占位，不能从数组里删掉**
     *
     * 主进程按 `items[currentIndex + offset]` 取后续曲目，数组下标必须与播放队列
     * 严格一一对应；删元素会让下标整体前移，预热到别的歌。
     * 主进程对 `null` / 缺 `platform`/`id` 的条目直接 `continue`
     * （`shared/lx-runtime/main/preload-queue.ts` 的 `setPreloadQueue`）。
     *
     * 为什么本地歌不能进 lx：它根本不需要音源脚本（`local-plugin` 用
     * `musicItem.url` 直接出 `file://`），交给 lx 只会触发跨平台匹配
     * （实测日志 `跨平台匹配命中：本地:<md5> → tx:<mid>`），既白占取址配额，
     * 又会把本地歌预热点成网络上另一首同名歌。
     */
    await LxRuntime.setPreloadQueue(
        items.map((item) =>
            item.platform === localPluginName
                ? null
                : {
                    platform: item.platform,
                    id: item.id,
                    title: item.title,
                    artist: item.artist,
                    duration: item.duration,
                },
        ),
        currentIndex,
    );
}

/**
 * 取消预加载。
 *
 * `preempted` 是主进程内部态，渲染侧**不要传**（D-31）。
 *
 * @param reason 原因
 */
export async function cancelPreload(
    reason: "music-changed" | "queue-changed" | "dispose",
): Promise<void> {
    await LxRuntime.cancelPreload(reason);
}

/**
 * 取诊断信息（音源管理页 / 单测断言用）。
 *
 * @returns 诊断快照
 */
export async function getDiagnostics(): Promise<Awaited<ReturnType<typeof LxRuntime.getDiagnostics>>> {
    return LxRuntime.getDiagnostics();
}

/**
 * 全局是否存在「启用中且声明了 musicUrl」的落雪音源（播放前守卫的**主要**判据）。
 *
 * ## 为什么判据必须来自这里
 * `MediaSourceService` 的 ①.5 分支要回答「用户到底有没有导入过音源」。
 * 这个问题的答案只能在**播放真正会用的那套注册表**里：
 * 落雪运行时的脚本实例（`userData/wujie-sources`，经 orchestration 取址）。
 * 而 `PluginManager.getSortedSupportedPlugin("getMediaSource")` 读的是 legacy
 * MusicFree 插件目录（`userData/musicfree-plugins`）—— 两套注册表互不相干，
 * 用后者判前者就会「导入 5 个脚本仍然说没导入」，把播放彻底堵死。
 *
 * 注意它**不覆盖** legacy MF 插件那条路（那边恒 false），所以调用方（①.5）
 * 必须叠加 `listMusicSourcePlugins()` 一起判，「两个注册表都空」才拦。
 *
 * ## 除了明确说「没有」，一律按 `true`（有源）处理
 * 这个守卫只负责**改善提示文案**，不该成为新的阻断点：IPC 异常 / 主进程还没
 * 初始化完时，如果按 `false` 处理就会重新造出「什么都播不了」的回归。
 * 放行后真实链路自然会给出 `WJ-1005` / `WJ-1013` 与对应的既有提示。
 *
 * 所以判据写成「**不是明确的 false**」而不是「严格等于 true」：
 * 只有主进程明确回答 `false` 才拦，`undefined` / `1` / `"true"` 这类
 * 协议漂移（handler 换了实现、preload 版本不齐）都按有源放行 ——
 * 按 `=== true` 判会把它们判成「没源」，症状是「明明导入了音源却提示未导入」，
 * 而这种错误在类型层面完全看不出来（返回类型被 `as` 成布尔）。
 *
 * @returns 是否有可用取址源
 */
export async function hasUsableMusicSource(): Promise<boolean> {
    try {
        // `!== false`：只有明确的 false 才算「没源」，其余（含非布尔漂移）一律放行
        return (await LxRuntime.hasUsableMusicSource()) !== false;
    } catch {
        return true;
    }
}

/**
 * 清解析缓存（T10 单条重试第 ① 步）。
 *
 * 只清解析缓存：不动匹配缓存与熔断（那两步各有独立入口，语义不同）。
 */
export async function clearResolveCache(): Promise<void> {
    await LxRuntime.clearResolveCache();
}

/**
 * 重置熔断（T10 单条重试第 ② 步）。
 *
 * **必须在重跑之前调用**：否则重跑第一条 attempt 就是 `breakerOpen`，
 * 脚本连一次都不会被调到 —— 用户看到的就是「点了没有任何反应」。
 */
export async function resetBreaker(): Promise<void> {
    await LxRuntime.resetBreaker();
}
