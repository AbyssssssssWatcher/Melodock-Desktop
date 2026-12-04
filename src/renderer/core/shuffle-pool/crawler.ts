/**
 * @file renderer/core/shuffle-pool/crawler.ts
 * @description
 * 抓取编排：**歌单标签 → 歌曲标签** 的降维过程。
 *
 * ## 一轮同步做了什么
 *
 * 1. 拿两个平台的歌单分类标签（`getTagGroups`），拍平、剔除「全部」；
 * 2. 按「学到的权重 → 最久没抓 → 轮转」排标签（`plan.orderTagCandidates`）；
 * 3. 交叉合并两个平台的标签队列，按预算逐个抓：`getSquare` 取前 N 张歌单
 *    → `getSheetDetail` 取前 M 首 → 落库；
 * 4. 用「收藏 + 播放历史」当种子，重算标签权重（`plan.planTagWeights`）；
 * 5. 淘汰 30 天没再出现的歌、把池子裁到 5000 首以内；
 * 6. 写 `lastRunAt` / `tagCursor` / `lastStats`。
 *
 * ## 三条硬约束（改之前先想清楚）
 *
 * - **绝不 throw**：启动阶段是 `void syncShufflePoolIfDue()` 调的，
 *   一个未捕获的 rejection 会在控制台变成「应用启动时随机的红字」；
 * - **绝不超预算**：单轮最多 120 张歌单（`POOL.MAX_PLAYLISTS_PER_RUN`），
 *   这是每日后台任务，不是全量爬虫；
 * - **连续失败就停**：越失败越请求只会让平台更快把 IP 拉黑，
 *   3 次连续失败直接放弃本轮（下一轮再来）。
 *
 * ## 依赖全部注入
 *
 * `IPoolStore` + `IPoolSource` + `loadSeeds` + `sleep` + `random` 都可注入，
 * 所以本文件在单测里跑的是**同一份编排代码**，不连 Dexie、不连网络、不 sleep。
 */

import type { IRemoteSheet, IRemoteSheetBrief, SheetPlatform } from "@shared/platform-adapter/main/types";
import { songKeyOf } from "@renderer/core/recommend/keys";
import { POOL } from "./consts";
import {
    accumulateTagWeights,
    flattenTagGroups,
    interleaveTagCandidates,
    orderTagCandidates,
    planTagWeights,
    type ITagCandidate,
} from "./plan";
import {
    playlistKeyOf,
    splitTagKey,
    type IPoolPlaylistRow,
    type IPoolSongRow,
    type IPoolSource,
    type IPoolStore,
    type ISeedSong,
    type ITagWeightRow,
} from "./types";

/** 抓取选项（全部可缺省；单测用来把延迟 / 随机 / 时钟变成确定值） */
export interface ICrawlOptions {
    /** 参与的平台（默认 `POOL.PLATFORMS`） */
    platforms?: readonly SheetPlatform[];
    /** 本轮歌单预算（默认 60，硬上限 120） */
    maxPlaylists?: number;
    /** 每个标签最多几张歌单（默认 3） */
    perTag?: number;
    /** 每张歌单最多取几首（默认 60） */
    songsPerPlaylist?: number;
    /** 并发（默认 2） */
    concurrency?: number;
    /** 同一张歌单的复抓冷却（默认 24h） */
    playlistTtlMs?: number;
    /** 歌曲多久没再出现就淘汰（默认 30 天） */
    staleMs?: number;
    /** 池子容量上限（默认 5000） */
    maxSongs?: number;
    /** 时钟（默认 `Date.now`） */
    now?: () => number;
    /** 随机源（默认 `Math.random`） */
    random?: () => number;
    /** 延迟实现（默认 `setTimeout`，单测注入空实现） */
    sleep?: (ms: number) => Promise<void>;
    /**
     * 种子来源（收藏 + 播放历史）。
     *
     * 不传 = 跳过标签权重重算（单测里 crawler 只管抓取编排，权重另有 `plan.test`）。
     * 生产实现在 `seeds.ts`（读主库）。
     */
    loadSeeds?: () => Promise<ISeedSong[]>;
}

/** 一轮同步的结果（同时作为 `lastStats` 落库） */
export interface ICrawlResult {
    /** 本轮成功写入 / 刷新的歌单数 */
    playlists: number;
    /** 本轮扫过的歌曲次数（含合并，**不是**净新增） */
    songsTouched: number;
    /** 净新增进池子的歌曲数 */
    added: number;
    /** 成功拉到广场页的标签数 */
    tags: number;
    /** 本轮重算的标签权重条数 */
    tagWeights: number;
    /** 因过期 / 超容被淘汰的歌曲数 */
    removed: number;
    /** 是否因连续失败提前中止 */
    aborted: boolean;
    /** 是否整体失败（本地异常，非网络） */
    failed: boolean;
    /** 本轮写入的 `lastRunAt`（一张歌单都没抓到就是 null） */
    lastRunAt: number | null;
    /** 耗时（毫秒，调试用） */
    durationMs: number;
    /**
     * 是否因为「一个口味种子都没有」而整轮跳过。
     *
     * 只用于日志/调试：跳过时 `playlists` / `songs` 都是 0，
     * `lastRunAt` 故意不写（用户听歌后的下一次启动要能立刻跑起来）。
     */
    skippedNoSeed?: boolean;
}

/** 默认延迟实现（单测注入空实现后整轮跑在毫秒级） */
async function defaultSleep(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) {
        return;
    }
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
}

/** 把任意输入钳成 `[min, max]` 的整数 */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
    const raw = Number.isFinite(value) ? Math.floor(value as number) : fallback;
    if (raw < min) {
        return min;
    }
    if (raw > max) {
        return max;
    }
    return raw;
}

/** 一轮抓取的内部可变状态（避免一堆闭包变量满天飞） */
interface ICrawlState {
    /** 队列里下一个待处理标签的下标 */
    next: number;
    /** 已**预订**的歌单数（预算按预订算，两个 worker 才不会一起冲破预算） */
    claimed: number;
    /** 成功落库的歌单数 */
    done: number;
    songsTouched: number;
    added: number;
    tags: number;
    removed: number;
    /**
     * 连续失败次数（**按请求类型分开数**）。
     *
     * 为什么不合成一个：广场页成功、详情一直失败时，合成一个计数器会被
     * 「广场页成功」反复清零 —— 于是详情连续失败几十次都不中止，
     * 正好把预算全花在必然失败的请求上（最容易招来风控）。
     */
    squareFailures: number;
    detailFailures: number;
    aborted: boolean;
    /** 成功处理过的标签里，队列下标最大的那个（写 `tagCursor` 用） */
    cursorIndex: number;
}

/** 空结果（异常兜底） */
function emptyResult(durationMs: number): ICrawlResult {
    return {
        playlists: 0,
        songsTouched: 0,
        added: 0,
        tags: 0,
        tagWeights: 0,
        removed: 0,
        aborted: false,
        failed: true,
        lastRunAt: null,
        durationMs,
    };
}

/**
 * 抓一轮歌单广场，把「歌单标签」降维成「歌曲标签」写进池子。
 *
 * @param store 池子存储（生产 = Dexie，单测 = 内存）
 * @param source 平台数据源（生产 = `PlatformAdapter`，单测 = 假数据）
 * @param options 选项（预算 / 限速 / 时钟 / 随机源 / 种子来源）
 * @returns 本轮统计（**永不 reject**）
 */
export async function crawlShufflePool(
    store: IPoolStore,
    source: IPoolSource,
    options: ICrawlOptions = {},
): Promise<ICrawlResult> {
    const now = options.now ?? Date.now;
    const startedAt = now();
    /**
     * ---- ⓪ 没有任何口味种子：这轮不抓 ----
     *
     * 池子的**唯一**用途是「按你的口味挑没听过的歌」，而口味信号只来自
     * 收藏 + 播放历史（`seeds.ts`）。一个全新安装（没登录、没收藏、没听过）
     * 跑一轮的结果是：抓回一堆歌，`tagWeights` 全是 0，打分只剩 ±5% 随机抖动 ——
     * 之后这些歌会一直留在池子里，等用户真有了口味信号，它们照样靠随机抖动
     * 混进推荐里（实测全新配置启动一次就落了 20 张歌单 / 1120 首歌，权重 0 条）。
     *
     * 所以没有种子就**直接返回、什么都不写**：不占预算、不发请求、
     * 也不写 `lastRunAt` —— 用户第一次听歌之后的下一次启动立刻就能正常跑。
     */
    if (options.loadSeeds) {
        let seedCount = 0;
        let seedReadOk = false;
        try {
            seedCount = ((await options.loadSeeds()) ?? []).length;
            seedReadOk = true;
        } catch (error) {
            /**
             * 读种子失败（主库还没开好）**不等于**没有种子：
             * 池子里可能已经有上一轮算好的权重，那照样能抓。
             * 所以这里只是"读不出来"，继续走正常流程（行为与改动前一致）。
             */
            console.warn("[shuffle-pool] 读取口味种子失败，按「沿用旧权重」继续", error);
        }
        if (seedReadOk && seedCount === 0) {
            return {
                playlists: 0,
                songsTouched: 0,
                added: 0,
                tags: 0,
                tagWeights: 0,
                removed: 0,
                aborted: false,
                // 不是失败：本来就不该跑
                failed: false,
                lastRunAt: null,
                durationMs: Math.max(0, now() - startedAt),
                skippedNoSeed: true,
            };
        }
    }
    try {
        return await runCrawl(store, source, options, startedAt);
    } catch (error) {
        // 走到这里说明是本地问题（Dexie 被关掉 / 注入的 store 抛错），
        // 不是网络问题。仍然不往上抛：启动阶段的调用方不会 catch。
        console.warn("[shuffle-pool] 本轮抓取异常终止", error);
        return emptyResult(now() - startedAt);
    }
}

/**
 * 真正的抓取流程（`crawlShufflePool` 的 try 内容）。
 *
 * @param store 池子存储
 * @param source 平台数据源
 * @param options 选项
 * @param startedAt 开始时间
 * @returns 本轮统计
 */
async function runCrawl(
    store: IPoolStore,
    source: IPoolSource,
    options: ICrawlOptions,
    startedAt: number,
): Promise<ICrawlResult> {
    const now = options.now ?? Date.now;
    const random = options.random ?? Math.random;
    const sleep = options.sleep ?? defaultSleep;
    const platforms = ((options.platforms ?? POOL.PLATFORMS) as readonly SheetPlatform[]).filter(
        (platform): platform is SheetPlatform => typeof platform === "string" && platform.length > 0,
    );
    const budget = clampInt(
        options.maxPlaylists,
        POOL.PLAYLISTS_PER_RUN,
        1,
        POOL.MAX_PLAYLISTS_PER_RUN,
    );
    const perTag = clampInt(options.perTag, POOL.PLAYLISTS_PER_TAG, 1, 10);
    const songsPerPlaylist = clampInt(options.songsPerPlaylist, POOL.SONGS_PER_PLAYLIST, 1, 500);
    const concurrency = clampInt(options.concurrency, POOL.CONCURRENCY, 1, 4);
    const playlistTtlMs = clampInt(options.playlistTtlMs, POOL.PLAYLIST_TTL_MS, 0, Number.MAX_SAFE_INTEGER);
    const staleMs = clampInt(options.staleMs, POOL.STALE_MS, 0, Number.MAX_SAFE_INTEGER);
    const maxSongs = clampInt(options.maxSongs, POOL.MAX_SONGS, 1, Number.MAX_SAFE_INTEGER);

    /** 请求前的随机延迟（防风控；单测注入 sleep 后不真的等） */
    const pace = async (): Promise<void> => {
        const span = POOL.DELAY_MAX_MS - POOL.DELAY_MIN_MS;
        const ms = POOL.DELAY_MIN_MS + Math.floor(random() * (span + 1));
        await sleep(ms);
    };

    // ---- ① 读画像与游标 ----
    const existingWeights = (await store.getAllTagWeights()) ?? [];
    const existingByKey = new Map<string, ITagWeightRow>();
    const hints = new Map<string, { weight: number; updatedAt: number }>();
    for (const row of existingWeights) {
        if (!row?.key) {
            continue;
        }
        existingByKey.set(row.key, row);
        hints.set(row.key, { weight: row.weight, updatedAt: row.updatedAt });
    }
    const cursor = await store.getMeta<string>("tagCursor");

    // ---- ② 抓标签并排序（单平台失败只影响自己） ----
    const perPlatformLists: ITagCandidate[][] = [];
    for (const platform of platforms) {
        let groups = undefined as Awaited<ReturnType<IPoolSource["getTagGroups"]>> | undefined;
        try {
            groups = await source.getTagGroups(platform);
        } catch (error) {
            console.warn(`[shuffle-pool] ${platform} 分类标签获取失败，本轮跳过该平台`, error);
            groups = undefined;
        }
        perPlatformLists.push(orderTagCandidates(flattenTagGroups(platform, groups), hints, cursor));
    }
    const queue = interleaveTagCandidates(perPlatformLists);

    const state: ICrawlState = {
        next: 0,
        claimed: 0,
        done: 0,
        songsTouched: 0,
        added: 0,
        tags: 0,
        removed: 0,
        squareFailures: 0,
        detailFailures: 0,
        aborted: false,
        cursorIndex: -1,
    };
    /** 本轮真正处理过的标签（写 `updatedAt` 用，保留 name / group 供反馈显示） */
    const visited = new Map<string, ITagCandidate>();
    /**
     * 本轮歌曲行的**写穿缓存**。
     *
     * 为什么必须有它：两个 worker 可能同时命中同一首歌（同一首歌出现在两张
     * 歌单里），如果各自「读库 → 合并 → 写库」，后写的那个会把先写的标签**吞掉**
     * —— 实测就是 `tags` 只剩一个。缓存让「读 + 合并」在同一个同步块里完成，
     * `await 写库` 之后其他 worker 从缓存里读到的一定是合并后的结果。
     */
    const songCache = new Map<string, IPoolSongRow>();
    for (const row of (await store.getAllSongs()) ?? []) {
        if (row?.key) {
            songCache.set(row.key, row);
        }
    }

    /** 连续失败是否已达阈值 */
    const overFailureLimit = (): boolean =>
        state.squareFailures >= POOL.MAX_CONSECUTIVE_FAILURES ||
        state.detailFailures >= POOL.MAX_CONSECUTIVE_FAILURES;

    /**
     * 把一首歌并进池子：新歌插入，老歌合并 tags 并保留 state / firstSeenAt。
     *
     * @param song 平台返回的歌曲（`IRemoteSong` 可直接当 `IMusic.IMusicItem` 用）
     * @param tagKey 来源标签
     */
    const mergeSong = async (song: IMusic.IMusicItem, tagKey: string): Promise<void> => {
        const musicId = song?.musicId ?? song?.id;
        if (!song || !song.platform || !musicId) {
            return;
        }
        // 键口径交给 core/recommend/keys，绝不手拼（详见那个文件的说明）
        const key = songKeyOf(song);
        // ⚠️ 读缓存 + 合并 + 回写缓存必须同步完成，中间不能有 await（见 songCache 说明）
        const prev = songCache.get(key);
        const stamp = now();
        let row: IPoolSongRow;
        if (!prev) {
            row = {
                key,
                song,
                tags: [tagKey],
                state: "new",
                firstSeenAt: stamp,
                updatedAt: stamp,
            };
            state.added += 1;
        } else {
            const tags = prev.tags ?? [];
            row = {
                ...prev,
                // 用最新的歌曲对象：封面 / 时长可能在平台上更新过
                song,
                tags: tags.includes(tagKey) ? tags : [...tags, tagKey],
                // state 与 firstSeenAt **一律保留**：用户的反馈不能被一次抓取抹掉
                state: prev.state ?? "new",
                firstSeenAt: prev.firstSeenAt ?? stamp,
                updatedAt: stamp,
            };
        }
        songCache.set(key, row);
        state.songsTouched += 1;
        await store.putSong(row);
    };

    /** 单标签处理：广场页 → 前 N 张歌单 → 详情 → 落库 */
    const handleTag = async (tag: ITagCandidate, index: number): Promise<void> => {
        let briefs: IRemoteSheetBrief[] = [];
        try {
            await pace();
            briefs = (await source.getSquare(tag.platform, tag.tagId, perTag * 2)) ?? [];
            state.squareFailures = 0;
        } catch (error) {
            state.squareFailures += 1;
            console.warn(`[shuffle-pool] 标签「${tag.name}」广场获取失败`, error);
            return;
        }
        visited.set(tag.key, tag);
        state.tags += 1;
        state.cursorIndex = Math.max(state.cursorIndex, index);

        for (const brief of briefs.slice(0, perTag)) {
            if (state.aborted || state.claimed >= budget) {
                return;
            }
            const sheetId = (brief?.id ?? "").trim();
            if (!sheetId) {
                continue;
            }
            const platform = ((brief.platform ?? tag.platform) || tag.platform) as SheetPlatform;
            const key = playlistKeyOf(platform, sheetId);
            const previous = await store.getPlaylist(key);
            // 24h 内抓过的歌单：内容不会变，重抓纯浪费预算（也更容易被风控盯上）
            if (previous && now() - previous.fetchedAt < playlistTtlMs) {
                continue;
            }
            state.claimed += 1;
            let sheet: IRemoteSheet | null = null;
            try {
                await pace();
                sheet = await source.getSheet(platform, sheetId);
                if (sheet === null) {
                    // 端口约定：失败返回 null（生产实现内部已 catch 过 parseSheet 的抛错）。
                    // 计一次失败但**不中止整轮** —— 单张歌单坏了不该拖垮今天的同步。
                    state.detailFailures += 1;
                    console.warn(`[shuffle-pool] 歌单 ${key} 详情获取失败（返回 null）`);
                    if (overFailureLimit()) {
                        state.aborted = true;
                        return;
                    }
                    continue;
                }
                state.detailFailures = 0;
            } catch (error) {
                // 兜底：注入的 source 抛错也照样只算一次失败
                state.detailFailures += 1;
                console.warn(`[shuffle-pool] 歌单 ${key} 详情获取失败`, error);
                if (overFailureLimit()) {
                    state.aborted = true;
                    return;
                }
                continue;
            }
            const sheetTitle = sheet?.title ?? "";
            // 空歌单（`songs: []`）是**合法的**：照样写歌单行，24h 内不再重抓
            const songs = (sheet?.songs ?? []).slice(0, songsPerPlaylist);
            for (const song of songs) {
                await mergeSong(song, tag.key);
            }
            const row: IPoolPlaylistRow = {
                key,
                platform,
                id: sheetId,
                title: brief.title || sheetTitle,
                tagKey: tag.key,
                fetchedAt: now(),
                songCount: songs.length,
            };
            await store.putPlaylist(row);
            state.done += 1;
            if (state.done === 1) {
                // 心跳：第一张歌单刚落地就写 `lastProgressAt`。
                //
                // 为什么必须这么早写：一轮同步要跑 1~2 分钟，用户完全可能中途退出应用。
                // 那时歌单 / 歌曲行已经写进库了，但结尾的 `lastRunAt` 还没写 →
                // 下次启动被判成「冷启动」再跑满 120 张（真机实测发生过：
                // 库里有 3043 首歌 + 68 张歌单，`lastRunAt` 却是 null）。
                //
                // 只在**第一张**写，不是每张都写：一张没抓到的失败轮次不该留下心跳，
                // 否则「网络挂了一天」会被当成「刚同步过」而白等 22 小时。
                await store.setMeta("lastProgressAt", now());
            }
        }
    };

    // ---- ③ 并发抓取（共享队列，任一方中止就都停） ----
    const worker = async (): Promise<void> => {
        for (;;) {
            if (state.aborted) {
                return;
            }
            // 连续失败已达阈值：本轮直接放弃（防风控，见文件头）
            if (overFailureLimit()) {
                state.aborted = true;
                return;
            }
            if (state.claimed >= budget || state.next >= queue.length) {
                return;
            }
            const index = state.next;
            state.next += 1;
            await handleTag(queue[index], index);
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()),
    );

    // ---- ④ 标签权重：种子命中 + 用户反馈混合 ----
    const nowMs = now();
    const tagRows = new Map<string, ITagWeightRow>();
    for (const tag of visited.values()) {
        const existing = existingByKey.get(tag.key);
        tagRows.set(
            tag.key,
            existing
                ? { ...existing, updatedAt: nowMs }
                : {
                    key: tag.key,
                    platform: tag.platform,
                    tagId: tag.tagId,
                    name: tag.name,
                    group: tag.group,
                    weight: 0,
                    seedHits: 0,
                    updatedAt: nowMs,
                },
        );
    }
    let plannedCount = 0;
    if (options.loadSeeds) {
        try {
            const seeds = (await options.loadSeeds()) ?? [];
            if (seeds.length > 0) {
                // 用**整池**歌曲找种子，而不是只用本轮新抓的：
                // 否则「本轮没抓到种子歌」的那些日子权重会被算成 0（等于把口味洗掉）。
                const raw = accumulateTagWeights(seeds, [...songCache.values()]);
                const plan = planTagWeights(raw, existingWeights);
                for (const [key, value] of plan) {
                    const base = tagRows.get(key) ?? existingByKey.get(key);
                    const { platform, tagId } = splitTagKey(key);
                    tagRows.set(key, {
                        key,
                        platform: base?.platform ?? platform,
                        tagId: base?.tagId ?? tagId,
                        name: base?.name ?? tagId,
                        group: base?.group ?? "",
                        weight: value.weight,
                        seedHits: value.seedHits,
                        updatedAt: nowMs,
                    });
                }
                plannedCount = plan.size;
            }
        } catch (error) {
            console.warn("[shuffle-pool] 标签权重重算失败（保留旧权重）", error);
        }
    }
    for (const row of tagRows.values()) {
        await store.putTagWeight(row);
    }

    // ---- ⑤ 清理：过期 + 超容 ----
    state.removed = await cleanupSongs(store, songCache, nowMs, staleMs, maxSongs);

    // ---- ⑥ 写运行状态 ----
    const lastRunAt = state.done > 0 ? nowMs : null;
    if (lastRunAt !== null) {
        await store.setMeta("lastRunAt", lastRunAt);
    }
    if (state.cursorIndex >= 0 && state.cursorIndex < queue.length) {
        await store.setMeta("tagCursor", queue[state.cursorIndex].key);
    }

    const result: ICrawlResult = {
        playlists: state.done,
        songsTouched: state.songsTouched,
        added: state.added,
        tags: state.tags,
        tagWeights: plannedCount,
        removed: state.removed,
        aborted: state.aborted,
        failed: false,
        lastRunAt,
        durationMs: Math.max(0, now() - startedAt),
    };
    await store.setMeta("lastStats", result);
    return result;
}

/**
 * 清理：先删 30 天没再出现的，再把总数裁到上限以内。
 *
 * 两条保护：
 * - `state === "liked"` 的歌**永不删除**（用户明确喜欢过，删掉等于忘记）；
 * - 只按「最久没出现」淘汰，不按分数 —— 分数是浮动的，`updatedAt` 是事实。
 *
 * 数据来源用本轮缓存（已包含本轮所有写入），不再回库读一次：
 * 回库读会漏掉「写库还没 await 回来」的那几行，导致刚抓的歌被判成过期。
 *
 * @param store 池子存储
 * @param songCache 本轮歌曲缓存
 * @param nowMs 当前时间
 * @param staleMs 过期阈值
 * @param maxSongs 容量上限
 * @returns 删除条数
 */
async function cleanupSongs(
    store: IPoolStore,
    songCache: Map<string, IPoolSongRow>,
    nowMs: number,
    staleMs: number,
    maxSongs: number,
): Promise<number> {
    const all = [...songCache.values()];
    if (all.length === 0) {
        return 0;
    }
    const drop = new Set<string>();
    const staleBefore = nowMs - staleMs;
    for (const row of all) {
        if (row?.key && row.state !== "liked" && row.updatedAt < staleBefore) {
            drop.add(row.key);
        }
    }
    const remaining = all.filter((row) => row?.key && !drop.has(row.key));
    const overflow = remaining.length - maxSongs;
    if (overflow > 0) {
        const candidates = remaining
            .filter((row) => row.state !== "liked")
            .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
        for (const row of candidates.slice(0, overflow)) {
            drop.add(row.key);
        }
    }
    if (drop.size === 0) {
        return 0;
    }
    for (const key of drop) {
        songCache.delete(key);
    }
    await store.deleteSongs([...drop]);
    return drop.size;
}
