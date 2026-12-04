/**
 * @file main/cross-match-provider.ts
 * @description
 * 跨平台匹配的**生产接线**（主进程专用）。
 *
 * ## 这个文件解决的问题
 * 播放器对「歌单来源平台」和「播放取址平台」是解耦的：歌单可以来自汽水 / 酷狗 / 酷我
 * （这些平台只提供**曲目元信息**，不提供播放地址），取址则交给落雪音源脚本
 * （只覆盖网易云 `wy` / QQ `tx`）。于是「汽水歌单里的歌」必须先被匹配成
 * 「wy 或 tx 上的同一首歌」，才可能播得出来。
 *
 * 匹配逻辑本身在 `@shared/lx-runtime/main/cross-match`（三条件硬判定，禁止模糊匹配），
 * 但它是**纯逻辑**，搜哪个平台、怎么搜由调用方注入 —— 注入点就是本文件。
 *
 * ## 为什么放在 `src/main/` 而不是 `shared/`
 * `search` 必须走平台适配器（`@shared/platform-adapter/main`），适配器会发真实网络请求
 * 且依赖主进程的 `platform-http`（代理来自设置页）。把这段放进 `shared/` 会让
 * 「纯逻辑运行时」间接绑上 IO 依赖，单测就跑不动了。
 *
 * ## 之前为什么一首歌都播不出来
 * `ILxRuntimeOptions.matchMusicItem` 一直是 `undefined`：`resolve-orchestrator` 走到
 * 跨平台分支发现没有匹配实现，就记一条 `noCrossMatch`（"跨平台搜索未接入，跳过该平台兜底"）
 * 然后 `continue`。汽水歌单的平台顺序是 `["qishui", "wy", "tx"]`，`qishui` 没有取址源、
 * `wy`/`tx` 又被跳过 → 全盘失败，UI 右下角只显示「汽水」。
 */

import { getAdapter } from "@shared/platform-adapter/main";
import { matchMusicItem as crossMatch } from "@shared/lx-runtime/main/cross-match";
import { RateLimitError } from "@shared/platform-http/main";
import type { IPlatformSearchResult } from "@shared/platform-adapter/main";
import type { ILxRuntimeOptions } from "@shared/lx-runtime/main/index";

/** 单次跨平台搜索取的候选条数上限兜底（`cross-match` 传 15；仅在传入 limit 非法时使用） */
export const DEFAULT_CROSS_MATCH_SEARCH_LIMIT = 15;

/**
 * 平台搜索冷却（毫秒）。
 *
 * 取址链路的跨平台匹配**不走渲染侧那套节流**：一首汽水歌会被取址、预加载、
 * 换档重试反复触发，每次都去搜 wy —— 一旦网易云返回 405「请求过于频繁」，
 * 后续每次重试都继续撞，限流永远恢复不了（日志里同一个关键词连搜十几次）。
 *
 * 这里在**搜索抛错**时把该平台冷却 30s：冷却期内直接当「候选 0 条」返回，
 * 不再发网络请求。只冷却出错的平台（wy 限流不影响 tx）。
 */
const SEARCH_COOLDOWN_MS = 30_000;

/**
 * 是否是「平台限流」错误（主进程拿到的是适配器原始错误）。
 *
 * @param error 错误
 * @returns 是否限流
 */
function isRateLimitedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /频繁|rateLimited|too many requests/i.test(message);
}

/** 跨平台匹配实现（= `ILxRuntimeOptions.matchMusicItem` 的非空形态） */
export type CrossMatchProvider = NonNullable<ILxRuntimeOptions["matchMusicItem"]>;

/** `createCrossMatchProvider` 的选项 */
export interface ICrossMatchProviderOptions {
    /**
     * 告警回调（接到 `createLxRuntimeLogger()` 的 `warn`）。
     *
     * 用户排查「为什么这首歌没跨过去」时，唯一能看到的就是这里的日志：
     * 平台没有搜索能力、搜索抛错、搜索返回空，都在这里说明原因。
     * **不传则静默**（与 `cross-match` 的契约一致）。
     */
    onWarn?: (message: string, extra?: unknown) => void;
    /**
     * 命中回调（接到 `createLxRuntimeLogger()` 的 `info`）。
     *
     * 匹配成功是**正常路径**，走 `onWarn` 会把 `[warn]` 日志刷成噪音，
     * 但「这首歌是从哪个平台跨过来的、目标 id 是多少」又是排查
     * 「怎么放的不是我点的那个版本」的唯一线索，所以单独开一条 info 通道。
     */
    onInfo?: (message: string, extra?: unknown) => void;
}

/**
 * 创建跨平台匹配实现（注入给 `LxRuntime`）。
 *
 * 返回的函数签名与 `ILxRuntimeOptions.matchMusicItem` **逐字一致**：
 * `(item, target) => Promise<{ matched, code?, message }>`，
 * 因此编排层（`resolve-orchestrator`）拿到就能用，不需要适配层。
 *
 * 返回值里额外带了 `fromCache` / `candidateCount`（`ICrossMatchResult` 的字段），
 * 只是多给了诊断信息，**不参与**编排判定。
 *
 * @param options 选项（目前只有日志）
 * @returns 跨平台匹配函数
 *
 * @example
 * ```ts
 * setupLxRuntimeIpc({
 *     proxy: resolveLxProxyConfig(),
 *     logger: createLxRuntimeLogger(),
 *     matchMusicItem: createCrossMatchProvider({ onWarn: logger.logInfo }),
 * });
 * ```
 */
export function createCrossMatchProvider(options: ICrossMatchProviderOptions = {}): CrossMatchProvider {
    const onWarn: (message: string, extra?: unknown) => void = options.onWarn ?? (() => undefined);
    const onInfo: (message: string, extra?: unknown) => void = options.onInfo ?? (() => undefined);

    /** 各平台的搜索冷却截止时间（只在搜索抛错时设置） */
    const cooldownUntilByPlatform = new Map<string, number>();

    /**
     * 在目标平台搜索候选（跨平台匹配的**唯一 IO 出口**）。
     *
     * 只做「搜 + 裁剪」，**不做任何匹配判定** —— 判定必须留在 `cross-match` 里，
     * 否则「歌名完全相等 + 歌手有交集 + 时长差 ≤15s」这三条会散成两份、迟早写歪。
     *
     * @param platform 目标平台（`cross-match` 传 `CROSS_MATCH_TARGETS`：wy / tx / kg / qishui / bodian / mg）
     * @param keyword 搜索词（`歌名 歌手`）
     * @param limit 候选条数上限
     * @returns 候选数组；**任何异常都返回空数组**（一次搜索抖动不该冒泡成播放失败）
     */
    const search: NonNullable<Parameters<typeof crossMatch>[2]>["search"] = async (
        platform: string,
        keyword: string,
        limit: number,
    ) => {
        const target = String(platform ?? "").trim();
        // 冷却期内不再发请求：反复撞限流只会让平台的风控持续更久
        const cooldown = (cooldownUntilByPlatform.get(target) ?? 0) - Date.now();
        if (cooldown > 0) {
            onWarn(`跨平台匹配：${target} 搜索冷却中，跳过本次（剩余 ${Math.ceil(cooldown / 1000)}s）`, {
                platform: target,
                keyword,
            });
            // 冷却 = 限流未解除：抛 RateLimitError 让上层「不写负缓存」，而不是当成「没搜到」
            throw new RateLimitError(`${target}:search`, cooldown);
        }
        const adapter = target ? getAdapter(target) : null;
        if (!adapter) {
            onWarn(`跨平台匹配：没有 ${target || "(空)"} 平台的适配器，无法搜索`, { platform: target, keyword });
            return [];
        }
        // 契约上 `search` 是必选方法，但 `tier 0` 的平台实现里可能是空壳，防御一下
        if (typeof adapter.search !== "function") {
            onWarn(`跨平台匹配：平台 ${target} 未实现搜索，无法跨平台兜底`, { platform: target, keyword });
            return [];
        }

        let result: IPlatformSearchResult | null = null;
        try {
            // 契约：返回 `null` = **该平台没有搜索能力**（不是错误，上层直接跳过）
            result = (await adapter.search(keyword, 1)) ?? null;
        } catch (error) {
            if (isRateLimitedError(error)) {
                cooldownUntilByPlatform.set(target, Date.now() + SEARCH_COOLDOWN_MS);
                onWarn(`跨平台匹配：在 ${target} 搜索失败`, {
                    platform: target,
                    keyword,
                    message: error instanceof Error ? error.message : String(error),
                    cooldownMs: SEARCH_COOLDOWN_MS,
                });
                /**
                 * **限流必须上抛**（F1）：若这里 `return []`，`cross-match` 会把它当成
                 * 「搜索正常但没这首歌」，进而写 1 分钟负缓存 —— 用户点播时 6 个平台全跳过。
                 */
                throw error;
            }
            onWarn(`跨平台匹配：在 ${target} 搜索失败`, {
                platform: target,
                keyword,
                message: error instanceof Error ? error.message : String(error),
            });
            return [];
        }

        if (!result) {
            onWarn(`跨平台匹配：平台 ${target} 没有搜索能力，跳过该平台兜底`, { platform: target, keyword });
            return [];
        }

        const songs = Array.isArray(result.songs) ? result.songs : [];
        const maxCount =
            Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_CROSS_MATCH_SEARCH_LIMIT;

        // ⚠️ 这里**不许**排序、不许"挑最像的"：顺序即平台返回顺序，逐条交给 `isSameSong` 硬判定
        return songs
            .slice(0, maxCount)
            .filter((song) => Boolean(song) && Boolean(song.id))
            .map((song) => ({
                id: String(song.id),
                title: String(song.title ?? ""),
                artist: String(song.artist ?? ""),
                duration: typeof song.duration === "number" ? song.duration : undefined,
                // 专辑用于弱匹配的「双方都有专辑且差异极大 → 拒绝」判据；缺省不影响判定
                album: typeof song.album === "string" ? song.album : undefined,
            }));
    };

    return async (item, target) => {
        const result = await crossMatch(item, target, { search, onWarn });
        if (result.matched) {
            onInfo(
                `跨平台匹配命中：${item?.platform ?? "?"}:${item?.id ?? "?"} → ${result.matched.platform}:${result.matched.id}` +
                    `（${result.fromCache ? "缓存命中" : `候选 ${result.candidateCount} 条`}）`,
                { title: item?.title, artist: item?.artist },
            );
        }
        return result;
    };
}
