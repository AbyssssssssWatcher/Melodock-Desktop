/**
 * @file renderer/core/like-sync/merge-liked.ts
 * @description
 * 「拉取平台『我喜欢』→ 合并进本地『我喜欢』」的**编排层**（网络 + 写库都在这里，计划是纯函数）。
 *
 * ## 为什么和 `plan-liked-merge.ts` 分开
 *
 * - 计划函数必须能在 `node:test` 里直接跑（零 `window`、零 DB、零 i18n）；
 * - 编排层要做三件有副作用的事：**串行拉平台**、**一次性写本地**、**把失败收敛成人话**。
 *   把三者塞一个文件会让测试不得不 mock 一堆东西。
 *
 * ## 三条硬约束
 *
 * 1. **绝不二次写回平台**：条目是从平台读来的，再写回去等于「自己给自己点赞」。
 *    所以本模块用的是 `MusicSheet.frontend.addMusicToSheet(...)` ——
 *    **不是** `addMusicToFavorite(...)`。后者在写库成功后会 fire-and-forget 调
 *    `syncFavoriteBatchToPlatform`（见 `frontend/index.old.ts:216-223`），
 *    那才是「点♥️ → 同步到平台」那条链路。
 *    因此本模块**完全绕开** `MAX_PLATFORM_SYNC_BATCH(20)` / `MAX_PLATFORM_UNSYNC_BATCH(200)`
 *    这两道闸 —— 它们管的是「要不要向平台写」，而这里一个平台写请求都不发。
 * 2. **只加不删**：本模块只会 `add`，没有任何删除调用（清理重复项是 UI 侧的显式动作，
 *    且只删本地列表，见 `MusicSheetlikeView/components/Body`）。
 * 3. **永不抛异常**：调用点是按钮的 `onClick`，抛出去就是一条没人接的 unhandled rejection；
 *    所有异常都收敛成 `{ error }` 或 `failedPlatforms` 里的一条。
 *
 * ## 为什么要串行拉五个平台
 *
 * 五家并发打过去对平台侧是「一次小型刷接口」；串行只多几百毫秒，
 * 但失败原因可归因、顺序可预期、对风控更友好（与 `syncFavoriteBatchToPlatform` 同口径）。
 */

import type { ILikedSongsPage } from "@shared/platform-adapter/main/types";

import { LIKE_SYNC_PLATFORMS, type LikeSyncPlatform } from "./index";
import {
    LIKED_TIMELINE_ORDER_MODE,
    LIKED_TIMELINE_PLATFORM_ORDER,
    orderLikedItemsByTimeline,
    sortLikedTimelinePages,
} from "./order-liked";
import { LIKE_SOURCE_MD, withLikedSourcePlatform } from "./liked-source";
import {
    planLikedMerge,
    type ILikedMergePlan,
    type ILikedMergePlatformResult,
} from "./plan-liked-merge";

/**
 * 编排层依赖（单测注入；默认实现见 {@link createDefaultLikedMergeDeps}）。
 */
export interface ILikedMergeDeps {
    /**
     * 读一个平台的「我喜欢」（走 `platform-adapter` 渲染桥，**永不 reject** 是上游契约，
     * 但这里仍然会 catch —— 第三方 / 老版本主进程可能违约）。
     */
    fetchLikedSongs: (platform: LikeSyncPlatform) => Promise<ILikedSongsPage>;
    /**
     * 把待新增条目写进本地「我喜欢」。
     *
     * ⚠️ 实现方**必须**用 `addMusicToSheet(items, defaultSheet.id)`，
     * 不许用 `addMusicToFavorite`（那会顺带向平台写同步，见文件头）。
     */
    writeLocal: (songs: IMusic.IMusicItem[]) => Promise<void>;
    /**
     * 把合并后的**整份列表顺序**落库（可选）。
     *
     * ## 为什么需要它（用户反馈「合并后排序变乱」的根因）
     *
     * `writeLocal` 只往里**加**新条目，而 `addMusicToSheet` 对「我喜欢」是**前插**：
     * 已在本地的条目原地不动 → 合并后的整表是 `[平台块A][平台块B][旧混排]`，
     * 平台块交错，看起来就是「乱」。
     *
     * `order-liked.ts` 定义了「一次拼接」的顺序，但改造前**没有任何调用点**把它套到
     * 整表上（`applyLikedDisplayOrder` 只服务拖拽）。这里就是补上这一步。
     *
     * 不传 = 不排序（单测与「只要合并不要顺序」的调用方），行为与改造前**逐字节一致**。
     * 实现方应当只用 {@link orderLikedItemsByTimeline} 的结果落库，**不要**在库里删条目。
     */
    writeOrder?: (ordered: IMusic.IMusicItem[]) => Promise<void>;
}

/** 读一个平台的最终结果（含「拉取阶段抛了什么」） */
interface IFetchedPlatform {
    /** 归一后的平台 key */
    platform: LikeSyncPlatform;
    /** 适配器四态（拉取抛异常时为 `null`） */
    page: ILikedSongsPage | null;
    /** 拉取阶段异常文本（成功时为 `undefined`） */
    error?: string;
}

/** 一次合并的结果 */
export interface ILikedMergeRunResult {
    /** 纯函数算出来的计划（四类输出） */
    plan: ILikedMergePlan<IMusic.IMusicItem>;
    /** 本次实际提交给本地写库的条数（= `plan.toAdd.length`） */
    submitted: number;
    /** 本地是否写成功（`false` 时 `toAdd` 一首都没落库） */
    written: boolean;
    /**
     * 致命错误（平台层面的失败**不**算致命，它们进 `plan.failedPlatforms`）：
     * - `write_failed`：本地写库失败；
     * - `fetch_failed`：**所有**平台都因异常而失败（多半是渲染桥没加载）。
     */
    error?: "write_failed" | "fetch_failed";
    /** 本次尝试拉取的平台（顺序 = 串行顺序） */
    attemptedPlatforms: LikeSyncPlatform[];
    /**
     * 本次落库用的排序模式（见 `order-liked.ts`）。
     *
     * 只用于「顺序是怎么来的」这类排查，UI 不需要分支处理；
     * 它**不是**跨平台兜底优先级（那是 T05 的 `LIKE_FALLBACK_ORDER`，两套东西）。
     */
    orderMode: typeof LIKED_TIMELINE_ORDER_MODE;
    /**
     * **整表顺序是否已经被套成时间轴顺序并落库**。
     *
     * - `true`：本次合并后调用了 `writeOrder` 且没抛异常（列表顺序 = 平台拼接顺序）；
     * - `false`：没有新增条目 / 调用方没提供 `writeOrder` / 落库抛异常
     *   （此时列表仍是「新块前插 + 旧顺序」的形态，界面照常可用，只是没复排）。
     */
    reordered: boolean;
}

/** 空计划（异常兜底用） */
function emptyPlan<T extends IMusic.IMusicItem>(): ILikedMergePlan<T> {
    return {
        toAdd: [],
        existing: [],
        duplicates: [],
        failedPlatforms: [],
        partialPlatforms: [],
    };
}

/**
 * 把「要拉取的平台」按**用户拖拽定义的平台顺序**重排（执行 / 拼接共用同一份顺序）。
 *
 * ## 为什么需要它（用户反馈「顺序完全没按用户设定生效」的根因之一）
 *
 * {@link resolvePlatforms} 只负责「勾了谁、去重、过滤白名单」，它按**白名单固定顺序**
 * （`wy → tx → kg → qishui → bodian`）输出 —— 于是**实际串行拉取（执行）的顺序**与用户
 * 拖出来的顺序无关。用户把 QQ 拖到最前，网络请求却仍先打网易云，这与「执行必须严格按
 * 用户顺序串行」不符。
 *
 * 这里按 `order`（= 用户拖拽后的可拉取平台顺序）给 `platforms` 排序：
 * - `order` 里认识的按其下标；不认识的排在最后并**保持原相对顺序**；
 * - 排序比较器显式带原始下标做 tie-break，不依赖运行时 `sort` 的稳定性。
 *
 * ⚠️ 这**不是**跨平台兜底顺序（{@link LIKE_FALLBACK_ORDER}，两套语义，禁止复用）。
 *
 * @param order 用户拖拽后的平台顺序（通常来自 `platform-like-settings`）
 * @param platforms 已过滤 / 去重的平台集合（白名单顺序）
 * @returns 按用户顺序排好的平台（元素集合不变，仅顺序变化）
 */
function orderPlatformsForExecution(
    order: readonly string[],
    platforms: readonly LikeSyncPlatform[],
): LikeSyncPlatform[] {
    const normalized: string[] = [];
    for (const item of order ?? []) {
        const key = typeof item === "string" ? item.trim().toLowerCase() : "";
        if (key && !normalized.includes(key)) {
            normalized.push(key);
        }
    }
    const rankOf = (platform: string): number => {
        const index = normalized.indexOf(platform);
        return index === -1 ? normalized.length : index;
    };
    const decorated = platforms.map((platform, index) => ({
        platform,
        index,
        rank: rankOf(platform),
    }));
    decorated.sort((a, b) => a.rank - b.rank || a.index - b.index);
    return decorated.map((entry) => entry.platform);
}

/**
 * 把入参平台收敛成白名单里的 key（去重、保序，按白名单固定顺序输出）。
 *
 * 白名单就是 {@link LIKE_SYNC_PLATFORMS}（五家都有「我喜欢」读写能力）。
 * ⚠️ 这**不是**跨平台兜底顺序（T05）：这里只决定「拉谁」，顺序由
 * {@link orderPlatformsForExecution} 再按用户拖拽顺序重排（兜底顺序是另一套常量，禁止复用）。
 *
 * @param platforms 调用方指定的平台（不传 = 白名单全部）
 * @returns 归一后的平台列表（白名单固定顺序）
 */
function resolvePlatforms(platforms?: readonly string[]): LikeSyncPlatform[] {
    const requested = (platforms ?? []).map((platform) =>
        typeof platform === "string" ? platform.trim().toLowerCase() : "",
    );
    const whitelist = LIKE_SYNC_PLATFORMS as readonly string[];
    if (requested.length === 0) {
        return [...LIKE_SYNC_PLATFORMS];
    }
    const out: LikeSyncPlatform[] = [];
    for (const platform of requested) {
        if (!whitelist.includes(platform)) {
            continue;
        }
        const key = platform as LikeSyncPlatform;
        if (!out.includes(key)) {
            out.push(key);
        }
    }
    return out;
}

/**
 * 串行拉一个平台，把「抛异常」和「适配器四态」统一成 {@link IFetchedPlatform}。
 *
 * @param platform 平台 key
 * @param deps 依赖
 * @returns 拉取结果（**永不 reject**）
 */
async function fetchPlatform(
    platform: LikeSyncPlatform,
    deps: ILikedMergeDeps,
): Promise<IFetchedPlatform> {
    try {
        const page = await deps.fetchLikedSongs(platform);
        if (!page || typeof page.available !== "boolean") {
            // 桥返回了脏结构：当成「这家读不到」，但保留成 failed 而不是静默空
            return { platform, page: null, error: "invalid_result" };
        }
        return { platform, page };
    } catch (error) {
        return {
            platform,
            page: null,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

/**
 * `runLikedMerge` 的入参。
 *
 * 与「平台♥️歌曲管理」弹窗一一对应：
 * - `platforms`     = 用户在弹窗里**勾选**的平台（未勾选的不参与拉取合并）；
 * - `platformOrder` = 用户在弹窗里**拖拽**出的平台顺序（同步写入 MD 的拼接顺序）；
 * - `syncEnabled`   = 弹窗上方「开启同步功能」胶囊开关（关闭时条目归属 MD）。
 *
 * 三个字段全部可选：不传时行为与改造前**逐字节一致**（拉白名单全部、按默认时间轴顺序、
 * 条目按自身平台打标记），所以旧调用方与单测无需改动。
 */
export interface ILikedMergeOptions {
    /** 只拉这几家（不传 = 白名单全部）；未列出的白名单平台不会被请求 */
    platforms?: readonly string[];
    /**
     * 平台拼接顺序（不传 = `LIKED_TIMELINE_PLATFORM_ORDER`）。
     *
     * ⚠️ 这是**用户拖拽定义的展示顺序**，与跨平台兜底顺序 `LIKE_FALLBACK_ORDER` 无关，
     * 禁止复用后者。
     */
    platformOrder?: readonly string[];
    /**
     * 是否开启「同步到平台」功能（不传 = 视为开启）。
     *
     * 关闭时：新合并进来的条目统一打 `$likeSource='md'`（归属 MeloDuck 本地），
     * 且**不会**因合并而向任何平台发写请求（本模块本来就不写平台，这里只是统一「归属」口径）。
     */
    syncEnabled?: boolean;
    /**
     * 是否允许**整表按平台重新分桶重排**本地顺序（默认 `false`，安全默认）。
     *
     * ## 为什么默认 `false`（用户反馈「再进『我喜欢』位置跑回平台区块第一」的根因）
     *
     * 无新增条目时，旧实现只要调用方显式传了 `platformOrder` 就无条件
     * `persistTimelineOrder(local)` → **整表按平台重新分桶**。但「平台♥️歌曲管理 → 同步」
     * 弹窗每次都会传 `platformOrder`，于是**每次进页/启动的自动同步第二轮**都会把整表重排，
     * 覆盖掉首轮「整体置顶」以及用户后续的小范围手动拖动（新网易歌被排回 wy 桶第一位）。
     *
     * 现在只有「平台♥️歌曲管理」的**大范围操作**在弹确认后才显式传 `resetOrder:true`；
     * 自动路径（启动 / 进页）一律传 `false`，于是：
     * - `toAdd` 非空：仍走 {@link persistPinnedOrder} 增量置顶（不受影响）；
     * - `toAdd` 为空：**不重排**，保持本地顺序（不再把整表按平台分桶）。
     */
    resetOrder?: boolean;
}

/**
 * 拉取平台「我喜欢」并合并进本地「我喜欢」（**唯一入口**）。
 *
 * @param localSongs 本地「我喜欢」当前条目（计划函数的输入，不会被修改）
 * @param options 见 {@link ILikedMergeOptions}（不传 = 旧行为）
 * @param deps 依赖（单测注入；默认走渲染桥 + 本地写库）
 * @returns 结果（**永不抛异常**）
 */
async function runLikedMergeInternal(
    localSongs: readonly IMusic.IMusicItem[] | null | undefined,
    options: ILikedMergeOptions = {},
    deps: ILikedMergeDeps = getDefaultLikedMergeDeps(),
): Promise<ILikedMergeRunResult> {
    /**
     * 「拉谁 + 按什么顺序拼」。
     *
     * - 拉取集合：`options.platforms`（勾选平台）→ 白名单过滤去重；
     * - 拼接顺序：`options.platformOrder`（拖拽顺序）→ 供 `sortLikedTimelinePages` 使用；
     *   不传时回落 `LIKED_TIMELINE_PLATFORM_ORDER`（改造前的固定顺序，兼容旧调用方）。
     *
     * 两者都可以缺省，缺省即「白名单全部 / 默认顺序」。
     */
    const requestedPlatforms = resolvePlatforms(options?.platforms);
    /** 是否由调用方**显式**给了平台顺序（弹窗会传；旧调用方 / 单测不传） */
    const hasExplicitPlatformOrder =
        Array.isArray(options?.platformOrder) && options.platformOrder.length > 0;
    const platformOrder = hasExplicitPlatformOrder
        ? (options.platformOrder as readonly string[])
        : LIKED_TIMELINE_PLATFORM_ORDER;
    /**
     * **实际串行拉取的顺序**：
     * - 调用方显式给了 `platformOrder`（「平台♥️歌曲管理」弹窗每次都会传）→ 严格按用户拖拽顺序；
     * - 没给（旧调用方 / 单测）→ 保持「调用方传入的平台子集顺序」与改造前**逐字节一致**。
     *
     * 用户把 QQ 拖到最前就必须先打 QQ 的请求；这里用 {@link orderPlatformsForExecution}
     * 保证「执行按用户顺序串行」。
     */
    const attemptedPlatforms = hasExplicitPlatformOrder
        ? orderPlatformsForExecution(platformOrder, requestedPlatforms)
        : requestedPlatforms;
    /** 同步开关：只有显式 `false` 才算关闭（缺省 = 开启，与既有配置口径一致） */
    const syncEnabled = options?.syncEnabled !== false;
    /**
     * 是否允许整表按平台重新分桶重排（**默认 `false`**，安全默认）。
     *
     * 只有「平台♥️歌曲管理」的大范围操作在弹确认后才传 `true`；自动路径（启动 / 进页）
     * 全部为 `false` —— 无新增时绝不重排整表，避免把首轮整体置顶 / 用户手动拖动打回平台区块。
     */
    const resetOrder = options?.resetOrder === true;
    try {
        const fetched: IFetchedPlatform[] = [];
        for (const platform of attemptedPlatforms) {
            // 串行：见文件头「为什么要串行拉五个平台」
            fetched.push(await fetchPlatform(platform, deps));
        }

        const platformResults: ILikedMergePlatformResult<IMusic.IMusicItem>[] = fetched.map(
            (item) => {
                if (!item.page) {
                    return {
                        platform: item.platform,
                        available: false,
                        needLogin: false,
                        whole: false,
                        songs: [],
                        ...(item.error ? { error: item.error } : {}),
                    };
                }
                return {
                    platform: item.platform,
                    available: item.page.available === true,
                    needLogin: item.page.needLogin === true,
                    whole: item.page.whole === true,
                    ...(typeof item.page.total === "number" ? { total: item.page.total } : {}),
                    songs: Array.isArray(item.page.songs) ? item.page.songs : [],
                    /**
                     * **把适配器给出的失败原因带进计划层**（1.2.0 修复「QQ / 酷狗一律提示不支持」）。
                     *
                     * 约定（见 `ILikedSongsPage.error`）：`available:false` 且带 `error`
                     * 表示「有该能力但本次请求失败」；`planLikedMerge` 会据此归类成
                     * `failed`（提示「读取失败」）而不是 `unsupported`（提示「不支持」）。
                     *
                     * 缺失 / 空串时不写字段，旧适配器与既有单测的 `deepEqual` 不受影响。
                     */
                    ...(typeof item.page.error === "string" && item.page.error
                        ? { error: item.page.error }
                        : {}),
                };
            },
        );

        /**
         * **每条待新增条目的「来源平台」**（按对象引用记录，避免 `platform:id` 键在
         * 「歌曲自身没带 platform」时跨平台串味）。
         *
         * ## 为什么需要它（用户反馈「拉取回来的歌大量被误判成 MD」的根因）
         *
         * `plan.toAdd` 里的对象来自各平台页的 `songs`，但**并非所有适配器都会给歌曲带上
         * `platform`**（个别桥 / 老数据进行不保证）。改造前 `withLikedSourcePlatform(song)`
         * 只认 `song.platform`：拿不到就打不上 `$likeSource`，最终「平台」列回落到
         * `item.platform`（同样缺失）→ 被误显示成 MeloDock。
         *
         * 而**拉取结果本身一定知道平台**（`page.platform` = 我们请求的那一家）。
         * 所以这里以「页的平台」为权威来源：`toAdd` 对象引用 → 页平台。
         */
        const sourcePlatformOf = new WeakMap<object, string>();
        for (const result of platformResults) {
            const sourcePlatform =
                typeof result.platform === "string" ? result.platform.trim().toLowerCase() : "";
            if (!sourcePlatform) {
                continue;
            }
            for (const song of result.songs ?? []) {
                if (song && typeof song === "object") {
                    sourcePlatformOf.set(song as object, sourcePlatform);
                }
            }
        }

        const local = (localSongs ?? []).filter(
            (song): song is IMusic.IMusicItem => Boolean(song),
        );

        /**
         * **平台拼接顺序**（`order-liked.ts`）：先把各平台结果按「平台先后 + 平台内
         * 原始顺序」排好，再交给计划函数。
         *
         * 只影响**遍历顺序**，不影响「谁进 `toAdd`」的判定 —— 集合完全不变，顺序确定：
         * - 平台先后由 `platformOrder` 决定（= 「平台♥️歌曲管理」弹窗里用户拖拽的顺序）；
         * - 未传 `platformOrder` 时回落 `LIKED_TIMELINE_PLATFORM_ORDER`（`wy → tx → kg → qishui → bodian`）；
         * - 同一平台内保留接口返回顺序（接口若给出收藏时间则按时间倒序）。
         *
         * 这**不是**跨平台兜底顺序（T05 的 `LIKE_FALLBACK_ORDER` 是另一套常量，
         * 用来决定「放不出来时先去哪家找替代音源」，两者互不引用）。
         */
        const timelinePlatforms = sortLikedTimelinePages(platformResults, { platformOrder });
        const plan = planLikedMerge<IMusic.IMusicItem>({
            local,
            platforms: timelinePlatforms,
        });

        /**
         * 「所有平台都异常失败」通常意味着渲染桥没加载（而不是五家同时抽风）——
         * 这种要单独报一句，否则用户看到「网易云/QQ/酷狗/汽水/波点 读取失败」五行
         * 也不知道是哪儿坏了。
         */
        const allFetchFailed =
            attemptedPlatforms.length > 0 &&
            plan.failedPlatforms.length === attemptedPlatforms.length &&
            plan.failedPlatforms.every((failed) => failed.reason === "failed");

        if (plan.toAdd.length === 0) {
            /**
             * ## 没有新增条目时：**仅当「大范围操作」显式要求重置**才整表重排
             *
             * 历史行为（用户反馈的根因）：只要调用方显式给了 `platformOrder`（「平台♥️歌曲管理」
             * 弹窗每次都会传），就无条件 `persistTimelineOrder(local)` → 整表按平台重新分桶。
             * 于是**每次进页 / 启动的自动同步第二轮**都会把首轮「整体置顶」和用户后续的小范围
             * 手动拖动覆盖掉（新网易歌被排回 wy 桶第一位）。
             *
             * 现在收敛到 {@link ILikedMergeOptions.resetOrder}：
             * - **自动路径**（启动 / 进页）传 `false` → 这里**不重排**，保持本地顺序；
             * - **「平台♥️歌曲管理 → 同步」大范围操作**弹确认后传 `true` → 才按用户拖拽的平台
             *   顺序把整表落库一次（「改平台顺序后点同步生效」这条既有能力保留）。
             *
             * ⚠️ 只重排、不增删：`persistTimelineOrder` 内部只调 `writeOrder`，
             * 且 `writeOrder` 的默认实现有「库里有、这份顺序里没有 → 放弃排序」的保护，绝不丢歌。
             */
            const reordered =
                !allFetchFailed && resetOrder && hasExplicitPlatformOrder && local.length > 0
                    ? await persistTimelineOrder(local, deps, platformOrder)
                    : false;
            return {
                plan,
                submitted: 0,
                written: true,
                ...(allFetchFailed ? { error: "fetch_failed" as const } : {}),
                attemptedPlatforms,
                orderMode: LIKED_TIMELINE_ORDER_MODE,
                reordered,
            };
        }

        /**
         * 给新条目打「来源平台」标记（`$likeSource`）。
         *
         * - 同步开启（默认）：标记 = **拉取结果的来源平台**（`page.platform`）；
         *   只有在页平台也拿不到时才回落到条目自身 `platform`。这样即使适配器没给歌曲
         *   带 `platform`，归属也是对的（不会被误判成 MD）；
         * - 同步关闭：标记统一为 {@link LIKE_SOURCE_MD}（`'md'`）—— 用户在弹窗里关掉同步后，
         *   「这些喜欢没有同步到任何平台，归属 MeloDock」，「平台」列因此显示 MD 图标。
         *
         * 另外：条目缺 `platform` 时用来源平台补全（落库后播放 / 打开歌手页都依赖它）。
         */
        const toAdd = plan.toAdd.map((song) => {
            if (!syncEnabled) {
                return withLikedSourcePlatform(song, LIKE_SOURCE_MD);
            }
            const sourcePlatform = sourcePlatformOf.get(song as object);
            const hasPlatform =
                typeof song.platform === "string" && song.platform.trim().length > 0;
            const enriched = sourcePlatform && !hasPlatform
                ? ({ ...song, platform: sourcePlatform } as IMusic.IMusicItem)
                : song;
            return withLikedSourcePlatform(enriched, sourcePlatform);
        });

        try {
            await deps.writeLocal(toAdd);
        } catch {
            return {
                plan,
                submitted: toAdd.length,
                written: false,
                error: "write_failed",
                attemptedPlatforms,
                orderMode: LIKED_TIMELINE_ORDER_MODE,
                reordered: false,
            };
        }

        /**
         * **本次新增整体置顶 + 旧条目原相对顺序**（用户需求：同步进来的歌置顶）。
         *
         * 用户反馈「网易云新收藏后，MD『我喜欢』里新歌没出现在最前」。旧实现把
         * `[...toAdd, ...local]` 交给 `persistTimelineOrder` 按**平台分桶**重排，
         * 结果只是「同一平台桶内」新歌在前，跨平台并不置顶（新同步的 tx 歌会排到
         * 全部 wy 旧歌之后）。
         *
         * 现在改为：
         * - `toAdd` 先按**平台拼接顺序**排好（保留平台先后，与 `writeLocal` 的入参一致）；
         * - 再把**本地旧条目原样跟随**（保持它们进入本函数时的相对顺序，不再按平台分桶，
         *   避免把用户此前拖出来的顺序打散）。
         *
         * 安全校验（库键集合必须覆盖、只写完整条目）仍在 `writeOrder` 的默认实现里兜底，
         * 这里只是把「预排好的整表」交给它，**不做任何删除**。
         */
        const reordered = await persistPinnedOrder(toAdd, local, deps, platformOrder);

        return {
            plan,
            submitted: toAdd.length,
            written: true,
            attemptedPlatforms,
            orderMode: LIKED_TIMELINE_ORDER_MODE,
            reordered,
        };
    } catch {
        // 理论上走不到（上面每一步都 catch 过），兜住「依赖实现违约」
        return {
            plan: emptyPlan<IMusic.IMusicItem>(),
            submitted: 0,
            written: false,
            error: "fetch_failed",
            attemptedPlatforms,
            orderMode: LIKED_TIMELINE_ORDER_MODE,
            reordered: false,
        };
    }
}

/**
 * 进行中的合并任务（用于「自动拉取」与手动「同步」**互斥**，避免并发重复拉）。
 *
 * 多入口（启动自动、进「我喜欢」页自动、弹窗里的手动「同步」）最终都汇到
 * {@link runLikedMerge}；这里做**并发去重**：若已有一轮在跑，后来的调用直接复用
 * 同一份 Promise 结果，不会对平台再打一遍请求（风控友好）。
 */
let inFlightMerge: Promise<ILikedMergeRunResult> | null = null;

/**
 * 拉取平台「我喜欢」并合并进本地「我喜欢」（**唯一对外入口**，带并发去重）。
 *
 * @param localSongs 本地「我喜欢」当前条目（计划函数的输入，不会被修改）
 * @param options 见 {@link ILikedMergeOptions}（不传 = 旧行为）
 * @param deps 依赖（单测注入；默认走渲染桥 + 本地写库）
 * @returns 结果（**永不抛异常**）
 */
export function runLikedMerge(
    localSongs: readonly IMusic.IMusicItem[] | null | undefined,
    options: ILikedMergeOptions = {},
    deps: ILikedMergeDeps = getDefaultLikedMergeDeps(),
): Promise<ILikedMergeRunResult> {
    if (inFlightMerge) {
        // 已有一轮在跑：复用它，避免同一时间窗向平台重复拉取
        return inFlightMerge;
    }
    const task = runLikedMergeInternal(localSongs, options, deps).finally(() => {
        if (inFlightMerge === task) {
            inFlightMerge = null;
        }
    });
    inFlightMerge = task;
    return task;
}

/**
 * 把合并后的整表顺序套成「平台拼接顺序」并落库。
 *
 * **永不抛异常**：合并本身已经成功，排序失败最多是「顺序没变」，
 * 不能反过来让 UI 显示「合并失败」。
 *
 * @param combined 合并后的整表（新块在前 + 本地旧条目）
 * @param deps 依赖
 * @param platformOrder 平台拼接顺序（用户拖拽顺序；缺省调用方会传默认值）
 * @returns 是否真的落库成功
 */
async function persistTimelineOrder(
    combined: readonly IMusic.IMusicItem[],
    deps: ILikedMergeDeps,
    platformOrder?: readonly string[],
): Promise<boolean> {
    if (typeof deps.writeOrder !== "function" || combined.length === 0) {
        return false;
    }
    try {
        await deps.writeOrder(
            orderLikedItemsByTimeline(
                combined,
                platformOrder && platformOrder.length > 0 ? { platformOrder } : {},
            ),
        );
        return true;
    } catch {
        return false;
    }
}

/**
 * 把「**本次新增整体置顶 + 旧条目原相对顺序**」的整表落库。
 *
 * 与 {@link persistTimelineOrder} 的区别：这里**不再按平台分桶重排整表**，
 * 而是只把 `toAdd` 按平台拼接顺序排好、整体放到最前，再把本地旧条目原样跟随。
 * 这样「本次新同步进来的歌」跨平台也一定在顶部，且旧歌之间的相对顺序不被破坏。
 *
 * 安全边界仍由 `deps.writeOrder` 的默认实现保证（库键集合必须全覆盖才写、
 * 只写完整条目、绝不删歌）；本函数只负责准备「预排好的整表」。
 *
 * 永不抛异常：排序失败最多是「顺序没变」，不能反过来让合并被判定为失败。
 *
 * @param toAdd 本次新增条目（完整条目，含平台/歌名等字段）
 * @param local 本地旧条目（顺序 = 进入合并时的相对顺序）
 * @param deps 依赖
 * @param platformOrder 平台拼接顺序（用户拖拽顺序；缺省用默认值）
 * @returns 是否真的落库成功
 */
async function persistPinnedOrder(
    toAdd: readonly IMusic.IMusicItem[],
    local: readonly IMusic.IMusicItem[],
    deps: ILikedMergeDeps,
    platformOrder?: readonly string[],
): Promise<boolean> {
    if (typeof deps.writeOrder !== "function") {
        return false;
    }
    if (toAdd.length === 0 && local.length === 0) {
        return false;
    }
    try {
        const pinnedToAdd = orderLikedItemsByTimeline(
            toAdd,
            platformOrder && platformOrder.length > 0 ? { platformOrder } : {},
        );
        await deps.writeOrder([...pinnedToAdd, ...local]);
        return true;
    } catch {
        return false;
    }
}

/**
 * 造默认依赖（**惰性 require**：两个模块在模块顶层就摸 `window` / Dexie，
 * 在 `node:test` 里加载会直接炸）。
 *
 * @returns 生产依赖
 */
export function createDefaultLikedMergeDeps(): ILikedMergeDeps {
    return {
        fetchLikedSongs: async (platform: LikeSyncPlatform): Promise<ILikedSongsPage> => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const bridge = require("@shared/platform-adapter/renderer")
                .default as typeof import("@shared/platform-adapter/renderer").default;
            return bridge.getLikedSongs(platform);
        },
        writeLocal: async (songs: IMusic.IMusicItem[]): Promise<void> => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const MusicSheet = require("@renderer/core/music-sheet")
                .default as typeof import("@renderer/core/music-sheet").default;
            /**
             * 只用 `addMusicToSheet`（**不**用 `addMusicToFavorite`）：
             * 后者会 fire-and-forget 同步到平台，见文件头「绝不二次写回平台」。
             */
            await MusicSheet.frontend.addMusicToSheet(songs, MusicSheet.defaultSheet.id);
        },
        /**
         * 整表顺序落库：**只重排，不增删**。
         *
         * ## 两条安全约束
         *
         * 1. `updateSheetMusicOrder` 是**整体覆盖**（`musicList` 换成传进去的那份），
         *    所以传进去的数组必须覆盖库里的全部条目，否则会「把没传的歌删掉」。
         *    这里先用库里当前的 thin refs 做**键集合比对**：
         *    - 我们这份顺序里有的、库里也有 → 保留；
         *    - 库里有、我们这份没有（并发写入：用户在合并期间又点了♥️）→ **放弃排序**
         *      （`return`，一个字都不写）。宁可顺序不动，也绝不丢歌；
         * 2. 写的是**完整条目**（`ordered` 来自 `runLikedMerge` 的整表，含歌名/歌手/封面）：
         *    `updateSheetMusicOrder` 会顺手把「当前打开展示的那份」也换成传入数组，
         *    传 thin refs（只有 `platform`/`id`）会让正在看的列表瞬间变成空行。
         */
        writeOrder: async (ordered: IMusic.IMusicItem[]): Promise<void> => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const MusicSheet = require("@renderer/core/music-sheet")
                .default as typeof import("@renderer/core/music-sheet").default;
            const sheetId = MusicSheet.defaultSheet.id;
            const sheets = MusicSheet.frontend.getAllSheets() ?? [];
            const target = sheets.find((sheet) => sheet.id === sheetId);
            if (!target) {
                return;
            }
            const keyOf = (song: IMedia.IMediaBase): string => `${song.platform}:${song.id}`;
            const dbKeys = new Set((target.musicList ?? []).map(keyOf));
            const orderedKeys = new Set(ordered.map(keyOf));
            /** 库里有、这份顺序里没有 = 合并期间又有新歌进来 → 放弃排序（见函数注释） */
            for (const key of dbKeys) {
                if (!orderedKeys.has(key)) {
                    return;
                }
            }
            /** 反过来：这份顺序里有、库里没有（写库静默失败的极端情况）→ 丢掉，绝不造幽灵条目 */
            const persisted = ordered.filter((song) => dbKeys.has(keyOf(song)));
            if (persisted.length !== dbKeys.size) {
                return;
            }
            await MusicSheet.frontend.updateSheetMusicOrder(sheetId, persisted);
        },
    };
}

/** 默认依赖缓存（惰性构造一次；单测不会走到这里） */
let defaultDepsCache: ILikedMergeDeps | null = null;

/**
 * 取默认依赖。
 *
 * @returns 默认依赖
 */
export function getDefaultLikedMergeDeps(): ILikedMergeDeps {
    if (!defaultDepsCache) {
        defaultDepsCache = createDefaultLikedMergeDeps();
    }
    return defaultDepsCache;
}

/* ------------------------------------------------------------------ */
/* 自动拉取（启动 / 进入「我喜欢」页）                                   */
/* ------------------------------------------------------------------ */

/** 自动拉取「我喜欢」的节流窗口（毫秒）：1 分钟内重复进入「我喜欢」页只触发一次。 */
export const AUTO_LIKED_MERGE_COOLDOWN_MS = 60_000;

/**
 * 上次**自动**触发的时间戳（模块级；启动与进页共用同一个节流窗口）。
 *
 * 只记录「确实要发起拉取」的那一次（未登录 / 未勾选不消耗），
 * 手动「同步」不经过这里，因此手动永远可用、不受节流限制。
 */
let lastAutoMergeAt = 0;

/** 自动合并是否正在推进（防重入；真正的并发去重由 {@link runLikedMerge} 的 `inFlightMerge` 保证）。 */
let autoMergeRunning = false;

/** 自动拉取要用的目标（已登录 + 已勾选 + 顺序 + 同步开关）。 */
export interface IAutoLikedMergeTargets {
    /** 已登录且被勾选的平台（白名单 key） */
    platforms: string[];
    /** 用户拖拽的平台拼接顺序 */
    platformOrder: string[];
    /** 是否开启「同步到平台」功能（决定新条目归属平台还是 MD） */
    syncEnabled: boolean;
}

/**
 * 自动拉取的依赖注入（单测注入；默认实现见 {@link defaultResolveAutoLikedMergeTargets}）。
 */
export interface IAutoLikedMergeHooks {
    /** 当前时间（毫秒），默认 `Date.now`（测试可注入假时钟） */
    now?: () => number;
    /** 节流窗口（毫秒），默认 {@link AUTO_LIKED_MERGE_COOLDOWN_MS} */
    cooldownMs?: number;
    /** 解析目标平台；返回 `null` 表示本次跳过（未登录 / 一家未勾选 / 读取失败） */
    resolveTargets?: () => Promise<IAutoLikedMergeTargets | null>;
    /** 读本地「我喜欢」完整条目（可异步；必须完整条目，交给合并做去重与写库） */
    readLocalSongs?: () => IMusic.IMusicItem[] | Promise<IMusic.IMusicItem[]>;
    /** 真正执行合并（默认 `runLikedMerge`） */
    merge?: (
        local: IMusic.IMusicItem[],
        options: ILikedMergeOptions,
    ) => Promise<ILikedMergeRunResult>;
}

/**
 * **静默**自动拉取一次平台「我喜欢」并合并进本地（启动 / 进入「我喜欢」页的入口）。
 *
 * ## 行为约定（与需求逐条对应）
 *
 * 1. **节流**：距上次自动触发 < `cooldownMs`（默认 1 分钟）直接跳过 —— 反复进出
 *    「我喜欢」页只触发一次；启动与进页共用这一个窗口。**只有真要拉取时才占用窗口**，
 *    未登录 / 一家未勾选不消耗（下次登录后仍能触发）。
 * 2. **仅登录 + 勾选平台**：默认 `resolveTargets` 读弹窗配置的勾选集合，再与
 *    `PlatformAuth.getAccounts()` 的 `loggedIn` 交集 —— 未登录平台一个请求都不发。
 * 3. **静默**：本函数**不弹任何 toast**，失败 / 限流一律吞掉（返回 `null`）。
 * 4. **与手动互斥**：走 {@link runLikedMerge}，与手动「同步」共享 `inFlightMerge`，
 *    并发时复用同一轮结果，不会重复打平台。
 * 5. **只加不删 / 去重**：完全复用 `runLikedMerge` 的 `planLikedMerge` 语义，本函数不改写。
 *
 * @param hooks 依赖注入（生产不传）
 * @returns 合并结果；被节流 / 无目标 / 失败时返回 `null`
 */
export async function maybeAutoMergeLiked(
    hooks: IAutoLikedMergeHooks = {},
): Promise<ILikedMergeRunResult | null> {
    const now = hooks.now ?? Date.now;
    const cooldownMs = hooks.cooldownMs ?? AUTO_LIKED_MERGE_COOLDOWN_MS;

    if (autoMergeRunning) {
        return null;
    }
    if (now() - lastAutoMergeAt < cooldownMs) {
        return null;
    }

    const resolveTargets = hooks.resolveTargets ?? defaultResolveAutoLikedMergeTargets;
    const readLocalSongs = hooks.readLocalSongs ?? defaultReadLocalLikedSongs;
    const merge =
        hooks.merge ?? ((local: IMusic.IMusicItem[], options: ILikedMergeOptions) =>
            runLikedMerge(local, options));

    autoMergeRunning = true;
    try {
        const targets = await resolveTargets();
        if (!targets || (targets.platforms ?? []).length === 0) {
            return null;
        }
        // 真要拉取时才占用节流窗口（避免「没登录时把窗口吃掉、登录后 1 分钟内进页不触发」）
        lastAutoMergeAt = now();
        const local = await readLocalSongs();
        return await merge(Array.isArray(local) ? local : [], {
            platforms: targets.platforms,
            platformOrder: targets.platformOrder,
            syncEnabled: targets.syncEnabled,
            /**
             * 自动路径（启动 / 进页）**一律不重排整表**：只做增量置顶，
             * 保持本地既有顺序（含首轮整体置顶、用户手动拖动）。
             * 只有「平台♥️歌曲管理」的大范围操作在弹确认后才显式传 `true`。
             */
            resetOrder: false,
        });
    } catch {
        // 自动拉取必须静默：任何异常都不冒泡、不提示
        return null;
    } finally {
        autoMergeRunning = false;
    }
}

/**
 * **测试辅助**：重置自动合并的节流 / 重入状态。
 *
 * 仅用于单测（生产调用方不要用）；`inFlightMerge` 会在任务结束时自行清空。
 */
export function resetAutoLikedMergeState(): void {
    lastAutoMergeAt = 0;
    autoMergeRunning = false;
}

/**
 * 默认目标解析（**惰性 require**：这些模块在顶层摸 `window` / AppConfig，
 * `node:test` 里加载会直接炸）。
 *
 * @returns 已登录且勾选的平台 + 顺序 + 同步开关；无可用平台时 `null`
 */
async function defaultResolveAutoLikedMergeTargets(): Promise<IAutoLikedMergeTargets | null> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const settingsMod = require("./platform-like-settings") as typeof import("./platform-like-settings");
    const settings = settingsMod.getPlatformLikeSettingsStore().get();
    const enabled = (settings.enabled ?? []).filter((key) =>
        settingsMod.isPullableLikePlatform(key),
    );
    if (enabled.length === 0) {
        return null;
    }
    let accounts: IAccount.IPlatformAccount[] = [];
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const PlatformAuth = require("@shared/platform-auth/renderer")
            .default as typeof import("@shared/platform-auth/renderer").default;
        accounts = await PlatformAuth.getAccounts();
    } catch {
        // 桥未就绪 / 读取失败：本次跳过（不误报、不消耗窗口）
        return null;
    }
    const loggedIn = new Set<string>(
        accounts
            .filter((account) => account?.status === "loggedIn")
            .map((account) => String(account.platform)),
    );
    const platforms = enabled.filter((key) => loggedIn.has(key));
    if (platforms.length === 0) {
        return null;
    }
    return {
        platforms,
        platformOrder: settingsMod.resolvePullPlatformOrder(settings.order),
        syncEnabled: settingsMod.readPlatformLikeSyncEnabled(),
    };
}

/**
 * 默认读本地「我喜欢」的**完整条目**（用于自动拉取时的去重与整表落库）。
 *
 * 不能用 `getAllSheets()[].musicList`：那是 thin refs（只有 `{platform,id}`），
 * 喂给计划函数会让「同名同歌手」判重失效，落库也会把列表写成一堆空行。
 *
 * @returns 完整条目（读不到时空数组）
 */
async function defaultReadLocalLikedSongs(): Promise<IMusic.IMusicItem[]> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const MusicSheet = require("@renderer/core/music-sheet")
        .default as typeof import("@renderer/core/music-sheet").default;
    const groups = await MusicSheet.frontend.getSheetSongsForMerge([
        MusicSheet.defaultSheet.id,
    ]);
    const group = groups?.[0];
    return Array.isArray(group?.songs) ? (group.songs as IMusic.IMusicItem[]) : [];
}