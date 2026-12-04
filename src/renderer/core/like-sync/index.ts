/**
 * @file renderer/core/like-sync/index.ts
 * @description
 * 「点♥️ → 同步到平台账号的『我喜欢』」的唯一入口。
 *
 * ## 需求（用户拍板的四条 + T05 的兜底）
 *
 * 1. **优先同步到歌曲自身平台**（`song.platform` ∈ `wy` / `tx` / `kg` / `qishui` / `bodian`）；
 *    平台是 `kw` / `local` / 其它 → **直接跳过**（不提示、不报错）；
 * 2. **双向**：点喜欢 → 平台加收藏；取消喜欢 → 平台取消收藏（幂等由适配器保证）；
 * 3. **失败只轻提示一次**（未登录 / 平台不支持 / 请求失败各一句人话），
 *    不重试、不弹窗、**绝不回滚本地收藏**；
 * 4. **受开关保护**（`playMusic.syncFavoriteToPlatform`，默认开）：
 *    关掉后**一个写请求都不发**，连 cookie 都不读；
 * 5. **（1.2.0 / T05）跨平台兜底**：自身平台写不进去（不支持 / 未登录 / 失败）时，
 *    按 `fallback-order.ts` 的 {@link LIKE_FALLBACK_ORDER}（QQ → 网易云 → 酷狗 → 汽水 → 波点）
 *    依次把这首歌**匹配**到别家再写；全部失败只提示一次「这首歌暂时无法同步」。
 *    兜底另受 `playMusic.likeFallbackToOtherPlatforms` 保护（默认开）。
 *
 * ## 为什么要一个单独的模块
 *
 * - **连点串行 + 最新意图胜出**：用户会连点♥️，同一首歌的写请求必须**串行**落地，
 *   而且最终状态要等于「用户最后一下」——`like → unlike → like` 三次连点如果按
 *   「同方向合并」处理，最后那一下会被吃掉（平台留在未收藏）。见 {@link ILikeSyncSlot}；
 * - **只在用户主动点的时候提示**：自动同步（启动同步、Folia 的收藏命令）**不提示**，
 *   由调用方传 `notify`，这里统一决定文案；
 * - **绝不抛异常**：调用点是 `void syncLikedToPlatform(...)` 的 fire-and-forget，
 *   抛出去只会变成一条没人接的 unhandled rejection（读开关 / 弹提示也要各自兜住）。
 *
 * ## 两个入口（**共用同一套串行槽位**，不是两条并发链）
 *
 * | 入口 | 何时用 | `run` 里做什么 |
 * | --- | --- | --- |
 * | {@link syncLikedToPlatform} | 只要「写自身平台」 | 写一次 |
 * | {@link syncLikedToPlatformWithFallback} | 点♥️（批量入口每首歌都走它） | 先写自身平台，失败再按兜底顺序试别家 |
 *
 * 两者都由 {@link runLikeSyncIntent} 承载「登记代际 → 等前一笔 → 复核代际 → 复用本轮成功
 * → 执行 → 提示一次 → 释放」，所以兜底**不会**破坏「最新意图胜出」。
 *
 * ## 单测怎么测
 *
 * 依赖全部走 {@link ILikeSyncDeps} 注入（默认实现在 {@link createDefaultDeps} 里**惰性**
 * require）—— 单测注入假实现后，这个模块**不碰 `window`、不碰 react、不碰 i18n**，
 * 可以直接在 `node:test` 里跑。
 */

import type { ISetSongLikedResult, SheetPlatform } from "@shared/platform-adapter/main/types";

import type { LikeFallbackPlatform } from "./fallback-order";
import {
    getDefaultLikeFallbackMirror,
    type ILikeFallbackMirrorLike,
} from "./fallback-mirror";
import {
    runLikeFallbackSync,
    type ILikeFallbackMatchOutcome,
} from "./fallback-sync";
import { getDefaultLikedSourceRecords } from "./liked-source-record";

/**
 * 能写「我喜欢」的平台白名单（1.2.0 扩到五家）。
 *
 * ⚠️ 白名单在这里只是「值不值得发请求」的第一道筛；**真正能不能写**由各适配器
 * 的 `setSongLiked` 决定（`kw` 仍然没有写端点，`wy` 缺 csrf 会回 `not_logged_in`）。
 * 平台不在这个名单里就**静默跳过**（不是错误，用户根本不该被打扰）。
 */
export const LIKE_SYNC_PLATFORMS = ["wy", "tx", "kg", "qishui", "bodian"] as const;

/** 白名单里的平台 key */
export type LikeSyncPlatform = (typeof LIKE_SYNC_PLATFORMS)[number];

/**
 * 写接口需要的**展示元数据**（目前只有酷狗用）。
 *
 * 三个字段都是「用户点♥️的那首歌」自身的展示信息，不是凭证、也不含播放地址。
 */
export interface ISetSongLikedMetaLike {
    title?: string;
    albumId?: string;
    mixSongId?: string;
}

/** 提示文案的 key（与 `res/lang/*.json` 的 `like_sync.*` 逐字一致） */
export type LikeSyncMessageKey =
    | "like_sync.success"
    | "like_sync.not_logged_in"
    | "like_sync.unsupported"
    | "like_sync.failed"
    /**
     * 「所有平台都试过了还是不行」——**只有跨平台兜底链路**会用到。
     *
     * 为什么要单独一句而不是复用 `like_sync.failed`：兜底之后用户面对的不是
     * 「某个平台写失败」，而是「这首歌在这几个平台上都不支持 / 都没有 / 都写不进去」，
     * 让他去「重试同一家」是误导。
     */
    | "like_sync.fallback_failed";

/** 一次同步请求 */
export interface ILikeSyncRequest {
    /** 歌曲平台（可能来自 `IMusic.IMusicItem.platform`，允许脏值） */
    platform?: string;
    /** 平台自己的歌曲 id（wy 数字 / tx mid / kg hash） */
    songId?: string;
    /** `true` = 加收藏；`false` = 取消收藏 */
    liked: boolean;
    /**
     * 是否提示结果。
     *
     * **只有用户主动点♥️才为 true**；自动同步 / Folia 命令 / 批量收藏一律 false
     * （批量收藏 50 首会弹 50 条 toast，那不是提示，那是骚扰）。
     */
    notify?: boolean;
    /**
     * 写接口需要的展示元数据（目前只有酷狗的 `playlist_tracks_add` 用）。
     *
     * 拿不到就省略：酷狗侧会退化成 `""|HASH|0|0`（歌不会错，只是歌单里那行没名字）。
     */
    meta?: ISetSongLikedMetaLike;
    /**
     * 跨平台兜底匹配用的**曲目信息**（只读，不落库、不进备份）。
     *
     * 兜底必须先把这首歌**匹配**到目标平台，而三条件硬判定要歌名 + 歌手 + 时长。
     * 拿不到就别传：匹配会失败，兜底就只试自身平台 —— **绝不乱配**。
     */
    title?: string;
    artist?: string;
    duration?: number;
}

/** 一次同步的结果 */
export interface ILikeSyncOutcome {
    /**
     * 本次是否真的**发起了写请求**。
     *
     * `false` 的三种来源，都**没有任何网络请求**：
     * 1. 开关关闭（含读开关抛异常，fail-closed）；
     * 2. 平台不在白名单 / 歌曲 id 非法；
     * 3. **被更新的意图取代**（连点时中间那一笔被作废，由最后一次点击负责落地）。
     *
     * 调用方据此可以断言「关掉开关后零写请求」。
     */
    attempted: boolean;
    /** 适配器结果（`attempted: false` 时为 `null`） */
    result: ISetSongLikedResult | null;
}

/** 可注入依赖（默认实现在 {@link createDefaultDeps}） */
export interface ILikeSyncDeps {
    /** 开关是否打开（读 `playMusic.syncFavoriteToPlatform`，缺省视为打开） */
    isEnabled: () => boolean;
    /** 发一次写请求（走 `platform-adapter` 的渲染桥，永不 reject） */
    setSongLiked: (
        platform: LikeSyncPlatform,
        songId: string,
        liked: boolean,
        meta?: ISetSongLikedMetaLike,
    ) => Promise<ISetSongLikedResult>;
    /**
     * 轻提示。
     *
     * @param level `success` = 成功；`warn` = 未登录 / 不支持 / 失败
     * @param messageKey 文案 key
     * @param platform 平台 key（用于取「网易云 / QQ 音乐 / 酷狗」这类展示名）
     */
    notify: (
        level: "success" | "warn",
        messageKey: LikeSyncMessageKey,
        platform: LikeSyncPlatform,
    ) => void;
    /**
     * 兜底开关（`playMusic.likeFallbackToOtherPlatforms`）。
     *
     * **缺省 = 关闭**（fail-closed）：单测里那一堆只关心「单平台写」的假依赖
     * 不需要关心兜底；生产默认实现读配置（默认开）。关掉时行为与 1.1.x **逐字节一致**
     * —— 只写自身平台，一个多余搜索都不发。
     */
    isFallbackEnabled?: () => boolean;
    /**
     * 把一首歌**匹配**到目标平台（必须走 `cross-match` 的三条件硬判定）。
     *
     * 缺省 = 没有匹配能力 → 兜底同样不启用（返回自身平台那一次的结果）。
     */
    matchToPlatform?: (
        song: ILikeSyncMatchSongLike,
        platform: LikeFallbackPlatform,
    ) => Promise<ILikeFallbackMatchOutcome>;
    /** mirror 记忆（缺省用 localStorage 单例） */
    mirror?: ILikeFallbackMirrorLike;
    /**
     * 允许作为**跨平台目标**的平台（可选，不传 = {@link LIKE_FALLBACK_ORDER}）。
     *
     * 只筛「跨平台匹配」的目标，不筛歌曲自身平台。留给单测与将来的「只兜底到
     * 指定平台」设置用；非法平台 key 会被丢掉。
     */
    crossTargets?: readonly string[];
    /**
     * 平台**当前是否可用**（已登录）。
     *
     * 只用来给 mirror 记忆做失效判断：探到不可用就**不发请求直接回到正常顺序**。
     * 缺省 = 不探测（靠写请求返回的 `not_logged_in` 来失效）。
     */
    isPlatformUsable?: (platform: LikeFallbackPlatform) => boolean | Promise<boolean>;
}

/** 兜底匹配需要的最小曲目信息（`IMusic.IMusicItem` 天然满足） */
export interface ILikeSyncMatchSongLike {
    platform?: string;
    id?: string;
    title?: string;
    artist?: string;
    duration?: number;
}

/**
 * 每首歌（`platform:id`）的**串行槽位**。
 *
 * ## 为什么不是「在途请求表 + 方向」
 *
 * 早先的实现按「同一 `platform:id` 且**同方向**就合并」，看起来能防连点，但
 * `like → unlike → like` 三次连点会这样落地：
 * 1. 第 1 次（like）立刻发出；
 * 2. 第 3 次（like）同方向 → 被合并进第 1 笔，**自己不发**；
 * 3. 第 2 次（unlike）在队列里，等第 1 笔落地后再发一次 unlike。
 * 结果：平台 = **未收藏**，本地 = **已收藏**，用户最后那一下被吃掉了。
 *
 * ## 现在的语义：串行 + 「最新意图胜出」+ 代际号
 *
 * - `chain` 保证同一首歌的写请求**严格串行**（平台侧不会收到乱序的两笔）；
 * - `generation` 每来一次新意图 +1；一笔请求在真正发出**之前**再核对一次代际，
 *   发现自己已被更新的意图取代 → **直接作废**（不发旧方向那一笔、不提示）。
 *
 * 于是 `like/unlike/like` 三次连点最终只落一次 `like`（平台 = 本地 = 已收藏），
 * 而「先收藏、过一会儿再取消」这种跨窗口操作仍然是两笔（方向都对）。
 */
interface ILikeSyncSlot {
    /** 执行链尾（含在途与排队），保证同一首歌的写请求串行 */
    chain: Promise<void>;
    /** 代际号：每次新意图 +1，用来判断「我这一笔是否已被更新的意图取代」 */
    generation: number;
    /**
     * 本轮爆发里**最后一次成功落地**的方向与结果。
     *
     * 用途：`like → unlike → like` 的最后一笔发现「平台已经是 like 了」（第一笔成功写的），
     * 就不必再发一次同样的幂等请求；直接复用那次结果。
     * 只在成功时记录 —— 失败后重试必须真的重发。
     */
    lastSuccess: { liked: boolean; result: ISetSongLikedResult } | null;
}

/**
 * 每首歌的串行槽位（`platform:id` → 槽位）。
 *
 * 只有「最新代际」的那一笔在执行结束时删表，所以不会因为并发而漏掉串行关系；
 * 稳态下同一时刻只有「正在点的那些歌」在表里。
 */
const slots = new Map<string, ILikeSyncSlot>();

/** 默认依赖的缓存（惰性构造一次；单测不会走到这里） */
let defaultDepsCache: ILikeSyncDeps | null = null;

/**
 * 平台归一：只有 `wy` / `tx` / `kg` 返回 key，其余返回 `null`。
 *
 * @param platform 原始平台标识（大小写 / 空白都可能脏）
 * @returns 归一后的平台 key
 */
/**
 * 从一首歌里挑出写接口需要的展示元数据（**只挑三个标量**）。
 *
 * 为什么要挑而不是整份 `$raw` 传下去：`$raw` 是平台原始对象，可能夹着
 * `payInfo` / `freeSign` 这类与写入无关、但**不该跨 IPC** 的字段。
 *
 * 只有酷狗用得上 `albumId` / `mixSongId`（`album_id` / `mixsongid`），其它平台会忽略。
 *
 * @param song 歌曲（`IMusic.IMusicItem` 的宽松结构）
 * @returns 元数据；一个字段都取不到时返回 null
 */
function metaOf(song: unknown): ISetSongLikedMetaLike | null {
    const item = (song ?? {}) as Record<string, unknown>;
    const raw = (item.$raw ?? {}) as Record<string, unknown>;
    const read = (value: unknown): string | undefined => {
        if (typeof value === "number" && Number.isFinite(value)) {
            return String(value);
        }
        if (typeof value === "string" && value.trim()) {
            return value.trim();
        }
        return undefined;
    };
    const title = read(item.title) ?? read(raw.songname) ?? read(raw.name);
    const albumId = read(raw.album_id) ?? read(raw.albumId);
    const mixSongId = read(raw.mixsongid) ?? read(raw.mixSongId) ?? read(raw.MixSongID);
    if (!title && !albumId && !mixSongId) {
        return null;
    }
    return {
        ...(title ? { title } : {}),
        ...(albumId ? { albumId } : {}),
        ...(mixSongId ? { mixSongId } : {}),
    };
}

function normalizePlatform(platform: unknown): LikeSyncPlatform | null {
    const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
    return (LIKE_SYNC_PLATFORMS as readonly string[]).includes(key)
        ? (key as LikeSyncPlatform)
        : null;
}

/**
 * 把适配器结果收敛成「一定是 `ISetSongLikedResult`」的形状。
 *
 * 防御第三方 / 老版本主进程：拿不到合法结构时按 `failed` 处理，
 * **不抛异常、不谎报成功**。
 *
 * @param raw 桥返回值
 * @returns 合法结果
 */
function normalizeResult(raw: unknown): ISetSongLikedResult {
    const value = raw as Partial<ISetSongLikedResult> | null | undefined;
    if (!value || typeof value.ok !== "boolean") {
        return { ok: false, reason: "failed", detail: "invalid_result" };
    }
    // `reason` 缺省 / 是脏值时按 `ok` 推：成功就是 `ok`，否则 `failed`（不编造细分原因）
    let reason: ISetSongLikedResult["reason"] = value.ok ? "ok" : "failed";
    if (
        value.reason === "ok" ||
        value.reason === "not_logged_in" ||
        value.reason === "unsupported" ||
        value.reason === "failed"
    ) {
        reason = value.reason;
    }
    return {
        ok: value.ok,
        reason,
        detail: typeof value.detail === "string" ? value.detail : undefined,
    };
}

/**
 * 结果 → 提示文案。
 *
 * 四种结果各有各的人话，**不能合成一句「同步失败」**：用户需要知道
 * 「是没登录」还是「这个平台本来就不同步」，否则他会一直点、一直失败。
 *
 * @param result 适配器结果
 * @returns 提示等级 + 文案 key
 */
function describeResult(result: ISetSongLikedResult): {
    level: "success" | "warn";
    messageKey: LikeSyncMessageKey;
} {
    switch (result.reason) {
        case "ok":
            return { level: "success", messageKey: "like_sync.success" };
        case "not_logged_in":
            return { level: "warn", messageKey: "like_sync.not_logged_in" };
        case "unsupported":
            return { level: "warn", messageKey: "like_sync.unsupported" };
        default:
            return { level: "warn", messageKey: "like_sync.failed" };
    }
}

/**
 * 真正发一次写请求（**永不 reject**）。
 *
 * @param platform 平台 key
 * @param songId 歌曲 id
 * @param liked 目标状态
 * @param meta 展示元数据（可选，酷狗写接口需要）
 * @param deps 依赖
 * @returns 归一后的结果
 */
async function executeOnce(
    platform: LikeSyncPlatform,
    songId: string,
    liked: boolean,
    deps: ILikeSyncDeps,
    meta?: ISetSongLikedMetaLike,
): Promise<ISetSongLikedResult> {
    try {
        return normalizeResult(await deps.setSongLiked(platform, songId, liked, meta));
    } catch {
        // 桥异常（preload 未加载等）：按失败处理，不向上抛
        return { ok: false, reason: "failed", detail: "bridge_error" };
    }
}

/**
 * 安全读开关：`isEnabled` 自己抛异常时按「关闭」处理（fail-closed）。
 *
 * 为什么必须兜住：默认实现要 `require("@shared/app-config/renderer")` 再读配置，
 * 配置损坏 / 模块未就绪都会抛。本模块的契约是「永不抛异常」，而调用点全是
 * `void syncLikedToPlatform(...)`（`frontend/index.old.ts`、shuffle 页），
 * 抛出去就是一条没人接的 unhandled rejection。
 *
 * 为什么按「关闭」而不是按「开启」：这个开关的语义是「允许向平台写数据」，
 * 读不到用户意图时**不能替用户授权写**（宁可这次不同步，也不能在用户关掉开关后写）。
 *
 * @param deps 依赖
 * @returns 是否开启
 */
function isEnabledSafely(deps: ILikeSyncDeps): boolean {
    try {
        return deps.isEnabled() !== false;
    } catch {
        return false;
    }
}

/**
 * 安全提示：提示本身失败绝不影响同步结果。
 *
 * @param deps 依赖
 * @param result 同步结果
 * @param platform 平台 key（提示里要展示的平台：**兜底成功时是实际落地的平台**）
 * @param describe 结果 → 文案的映射（兜底链路的「全失败」要换成另一句）
 */
function notifySafely(
    deps: ILikeSyncDeps,
    result: ISetSongLikedResult,
    platform: LikeSyncPlatform,
    describe: (
        result: ISetSongLikedResult,
    ) => { level: "success" | "warn"; messageKey: LikeSyncMessageKey } = describeResult,
): void {
    try {
        const { level, messageKey } = describe(result);
        deps.notify(level, messageKey, platform);
    } catch {
        // 提示失败（toast 未挂载 / i18n 未初始化）与「同步」无关，吞掉
    }
}

/**
 * 一次「意图」在串行槽位里的执行骨架（**单平台写与跨平台兜底共用这一份**）。
 *
 * ## 为什么必须共用
 *
 * 串行 + 代际号（最新意图胜出）是这个模块最贵的资产：`like → unlike → like` 三次连点
 * 只能落最后一下，且同一首歌的写请求严格串行。跨平台兜底如果自己再开一条链，
 * 那些语义会在两条链之间失效（旧意图的兜底可能在最新意图之后才落地）。
 *
 * 所以这里把「登记代际 → 等前一笔 → 复核代际 → 复用本轮成功结果 → 执行 → 提示 → 释放」
 * 抽成唯一入口，`run` 里具体是「写一家」还是「按顺序试五家」由调用方决定。
 *
 * @param params 意图参数
 * @returns 本次意图的结果
 */
async function runLikeSyncIntent(params: {
    /** 串行槽位的 key（同 key 的写请求严格串行） */
    key: string;
    /** 目标状态 */
    liked: boolean;
    /** 是否提示（只有用户主动点♥️才为 true） */
    notify: boolean;
    /** 依赖 */
    deps: ILikeSyncDeps;
    /**
     * 兜底兜到最坏情况时，提示里该展示哪个平台。
     *
     * 只在 `run` 意外抛异常（理论上不会发生）时用；正常路径的提示平台是
     * **实际落地的那家**。缺省用歌曲自身平台，避免「明明点的是网易云，提示说酷狗」。
     */
    platformForMessage: LikeSyncPlatform;
    /**
     * 真正执行这一次意图。
     *
     * **必须永不 reject**（返回 `{ result, platform }`，`platform` = 实际落地的平台）；
     * 抛出去会变成一条没人接的 unhandled rejection（调用点全是 fire-and-forget）。
     */
    run: () => Promise<{ result: ISetSongLikedResult; platform: LikeSyncPlatform }>;
    /** 结果 → 文案（默认四种结果各一句；兜底链路会换成「暂时无法同步」） */
    describe?: (
        result: ISetSongLikedResult,
    ) => { level: "success" | "warn"; messageKey: LikeSyncMessageKey };
}): Promise<ILikeSyncOutcome> {
    const { key, liked, notify, deps } = params;

    // 1) 登记这一次「意图」：先推进代际，好让还在排队的旧意图作废
    const slot: ILikeSyncSlot = slots.get(key) ?? {
        chain: Promise.resolve(),
        generation: 0,
        lastSuccess: null,
    };
    slot.generation += 1;
    const myGeneration = slot.generation;
    slots.set(key, slot);

    /** 只有在「自己仍是最新意图」时才删表，避免把后来者的串行关系删掉 */
    const releaseIfLatest = (): void => {
        if (slots.get(key) === slot && slot.generation === myGeneration) {
            slots.delete(key);
        }
    };

    // 2) 串行：等前一笔（含排队中的）落地。`run` 不会 reject，这里的 catch 只是兜底
    await slot.chain.catch(() => undefined);

    // 3) 等完之后再核一次代际：期间有更新的意图 → 我这一笔作废
    //    （`like → unlike → like` 的中间那笔就是这样被丢掉的，平台最终 = 最新意图）
    if (slot.generation !== myGeneration) {
        releaseIfLatest();
        return { attempted: false, result: null };
    }

    // 4) 已经是目标状态（本轮爆发里刚写成功同一方向）：不必再发一次幂等请求
    if (slot.lastSuccess && slot.lastSuccess.liked === liked && slot.lastSuccess.result.ok) {
        releaseIfLatest();
        return { attempted: false, result: slot.lastSuccess.result };
    }

    // 5) 发出（并把链接到 chain 上，让后续意图排在后面）
    const promise = params.run().catch(
        (): { result: ISetSongLikedResult; platform: LikeSyncPlatform } => ({
            result: { ok: false, reason: "failed", detail: "intent_threw" },
            platform: params.platformForMessage,
        }),
    );
    slot.chain = promise.then(
        () => undefined,
        () => undefined,
    );
    try {
        const { result, platform } = await promise;
        if (result.ok) {
            slot.lastSuccess = { liked, result };
        }
        if (notify) {
            notifySafely(deps, result, platform, params.describe);
        }
        return { attempted: true, result };
    } finally {
        releaseIfLatest();
    }
}

/**
 * 同步一次收藏状态到平台账号（**唯一入口**）。
 *
 * 行为顺序（每一步都可能「提前返回」）：
 * 1. 平台不在 `wy` / `tx` / `kg` → `{ attempted: false }`，**不提示、不报错**；
 * 2. 歌曲 id 为空 → `{ attempted: false }`（脏数据，静默跳过）；
 * 3. 开关关闭（或读开关时抛异常）→ `{ attempted: false }`，**一个请求都不发**；
 * 4. 同一首歌**串行**：等上一笔落地后，先核对「自己是否已被更新的意图取代」
 *    —— 取代了就作废（`{ attempted: false }`），否则发请求（见 {@link ILikeSyncSlot}）；
 * 5. 发请求 → 成功 / 失败按 `notify` 决定是否提示。
 *
 * @param request 请求（平台 / id / 目标状态 / 是否提示）
 * @param deps 依赖（单测注入；默认走真实配置 + 渲染桥 + toast）
 * @returns 结果（**永不抛异常**）
 */
export async function syncLikedToPlatform(
    request: ILikeSyncRequest,
    deps: ILikeSyncDeps = getDefaultDeps(),
): Promise<ILikeSyncOutcome> {
    const platform = normalizePlatform(request?.platform);
    const songId = typeof request?.songId === "string" ? request.songId.trim() : "";
    if (!platform || !songId) {
        // 平台不支持 / 脏数据：**静默跳过**（用户不该因为一首没有 id 的歌被打扰）
        return { attempted: false, result: null };
    }
    if (!isEnabledSafely(deps)) {
        // 关掉开关 = 连凭证都不读，更不会有任何写请求
        return { attempted: false, result: null };
    }

    const liked = request.liked === true;
    const notify = request.notify === true;
    const key = `${platform}:${songId}`;

    return runLikeSyncIntent({
        key,
        liked,
        notify,
        deps,
        platformForMessage: platform,
        run: async () => ({
            result: await executeOnce(platform, songId, liked, deps, request.meta),
            platform,
        }),
    });
}

/**
 * 兜底链路的「结果 → 文案」：**成功照常，失败一律「暂时无法同步」**。
 *
 * 这一层是整个「只提示一次」的实现位置：`runLikeSyncIntent` 在一次意图里只调一次
 * `notifySafely`，所以兜底试了五家也只会有**一条** toast；而失败文案不再细分
 * 「未登录 / 不支持 / 失败」——用户已经被告知「哪家都不行」，再让他去分辨是哪家的错
 * 只会更困惑。
 *
 * @param result 合并后的结果
 * @returns 提示等级 + 文案 key
 */
function describeFallbackResult(result: ISetSongLikedResult): {
    level: "success" | "warn";
    messageKey: LikeSyncMessageKey;
} {
    if (result.ok) {
        return { level: "success", messageKey: "like_sync.success" };
    }
    return { level: "warn", messageKey: "like_sync.fallback_failed" };
}

/**
 * 兜底开关：`isFallbackEnabled` 自己抛异常时按「关闭」处理（fail-closed）。
 *
 * 为什么按关闭：兜底会**额外搜索其它平台**（网络请求 + 可能的风控计数），
 * 读不到用户意图时不能替用户扩大请求面。
 *
 * @param deps 依赖
 * @returns 是否启用兜底
 */
function isFallbackEnabledSafely(deps: ILikeSyncDeps): boolean {
    if (typeof deps.isFallbackEnabled !== "function" || typeof deps.matchToPlatform !== "function") {
        return false;
    }
    try {
        return deps.isFallbackEnabled() === true;
    } catch {
        return false;
    }
}

/**
 * 跨平台兜底：先试歌曲自身平台，写不进去就按 {@link LIKE_FALLBACK_ORDER} 依次试其它平台。
 *
 * ## 行为（与产品拍板的四条一一对应）
 *
 * 1. **自身平台优先**（同平台不需要匹配，绝不会配错歌）；
 * 2. 自身平台回 `unsupported` / `not_logged_in` / `failed` → **继续试下一家**
 *    （未登录的平台同样要试：写请求自己会回答 `not_logged_in`）；
 * 3. 每家候选都要**先匹配**（`cross-match` 三条件硬判定），匹配不到就跳过那家；
 * 4. 全部失败 → **只提示一次**「这首歌暂时无法同步」，**绝不回滚本地收藏**
 *    （本地写库在更外层已经成功了）。
 *
 * ## 与 `syncLikedToPlatform` 的关系（**不是两条并发链**）
 *
 * 两者共用 {@link runLikeSyncIntent}：同一首歌（`platform:id`）的意图仍然**严格串行**、
 * 仍然由**代际号**决定「最新意图胜出」。区别只在 `run` 里是「写一家」还是「按顺序试五家」。
 *
 * ## 什么时候**不**兜底（保持 1.1.x 行为）
 *
 * - 兜底开关关着（`playMusic.likeFallbackToOtherPlatforms = false`）；
 * - 没有匹配能力（`deps.matchToPlatform` 未注入）。
 *
 * 这两种情况直接走 {@link syncLikedToPlatform}，一个多余搜索都不发。
 *
 * @param request 请求（平台 / id / 目标状态 / 是否提示 / 匹配用的歌名歌手时长）
 * @param deps 依赖（单测注入；默认走真实配置 + 渲染桥 + toast + localStorage 记忆）
 * @returns 结果（**永不抛异常**）
 */
export async function syncLikedToPlatformWithFallback(
    request: ILikeSyncRequest,
    deps: ILikeSyncDeps = getDefaultDeps(),
): Promise<ILikeSyncOutcome> {
    const platform = normalizePlatform(request?.platform);
    const songId = typeof request?.songId === "string" ? request.songId.trim() : "";
    if (!platform || !songId) {
        // 自身平台不在白名单（`kw` / `local` / 脏值）＝「自身平台都谈不上试」：
        // 与 1.1.x 一致地**静默跳过**，不替用户去猜「是不是想要同步到别家」。
        return { attempted: false, result: null };
    }
    if (!isEnabledSafely(deps)) {
        return { attempted: false, result: null };
    }
    if (!isFallbackEnabledSafely(deps)) {
        // 兜底未启用：完全回到单平台语义（含提示文案）
        return syncLikedToPlatform(request, deps);
    }

    const liked = request.liked === true;
    const notify = request.notify === true;
    const key = `${platform}:${songId}`;

    /** 匹配用的曲目信息（缺 title/artist 时 matchMusicItem 会直接判「无法搜索」→ 跳过别家） */
    const matchSong: ILikeSyncMatchSongLike = {
        platform,
        id: songId,
        ...(typeof request.title === "string" ? { title: request.title } : {}),
        ...(typeof request.artist === "string" ? { artist: request.artist } : {}),
        ...(typeof request.duration === "number" && Number.isFinite(request.duration)
            ? { duration: request.duration }
            : {}),
    };

    const matchToPlatform = deps.matchToPlatform as NonNullable<ILikeSyncDeps["matchToPlatform"]>;
    const mirror = deps.mirror ?? getDefaultLikeFallbackMirror();

    return runLikeSyncIntent({
        key,
        liked,
        notify,
        deps,
        platformForMessage: platform,
        describe: describeFallbackResult,
        run: async () => {
            const fallback = await runLikeFallbackSync({
                songKey: key,
                liked,
                sourcePlatform: platform,
                sourceSongId: songId,
                mirror,
                ...(deps.isPlatformUsable ? { isPlatformUsable: deps.isPlatformUsable } : {}),
                ...(deps.crossTargets && deps.crossTargets.length > 0
                    ? { crossTargets: deps.crossTargets }
                    : {}),
                matchToPlatform: (target) => matchToPlatform(matchSong, target),
                write: (target, targetSongId, isSourcePlatform) =>
                    executeOnce(
                        target,
                        targetSongId,
                        liked,
                        deps,
                        // 展示元数据（酷狗的 album/mixSongId）只对**原平台**有意义：
                        // 跨平台匹配出来的歌在目标平台上是另一条记录，套用原平台的
                        // albumId / mixSongId 只会写错行。目标平台拿不到元数据时，
                        // 酷狗侧退化成 `""|HASH|0|0`（歌不会错，只是那行没名字）。
                        isSourcePlatform ? request.meta : undefined,
                    ),
            });
            return {
                result: fallback.result,
                platform: fallback.platform ?? platform,
            };
        },
    });
}

/**
 * 清空串行槽位表（**仅供单测**使用）。
 *
 * 生产不需要：最新代际的那一笔结束时会把表项删掉。
 */
export function resetLikeSyncState(): void {
    slots.clear();
}

/**
 * 一次「批量收藏（加关注）」最多同步多少首到平台账号。
 *
 * ## 为什么必须有这道闸
 *
 * `addMusicToFavorite` 的调用点不止「用户点♥️」：
 * - `core/backup-resume/index.ts` 的 **overwrite 恢复**会把整份备份的「我喜欢」
 *   一次性喂进来（几千首是常态）；
 * - 歌单多选「收藏」也是批量（当前 UI 未接上按钮，但 API 面存在）。
 *
 * 没有闸门时，一份 5000 首的备份恢复 = **5000 个并发写请求**（`wy` 每首还要先读一次
 * uid 才拿到 `userid`），这在真实账号上是明确的风控 / 封号面，而且它**不代表用户在
 * 这一刻点了♥️** —— 批量恢复的语义是「把本地库对齐到备份」，不是「逐首表达喜欢」。
 *
 * 所以：超过 20 首的批次**整批跳过平台同步**（本地写库照常，一条请求都不发）。
 * 单首♥️ / 一次几十首以内的手动收藏不受影响。
 */
export const MAX_PLATFORM_SYNC_BATCH = 20;

/**
 * 一次「批量**取消**收藏」最多同步多少首（**比加收藏宽 10 倍**）。
 *
 * ## 为什么取消方向的上限更大
 *
 * 1. **风险面不同**：加收藏是**给账号新增关注关系**（会被记为一次「喜欢」行为，
 *    是平台风控真正盯的东西）；取消收藏是**减操作**，不给账号增加任何偏好数据；
 * 2. **不同步的代价不同**：「多加了一首」用户下次点♥️会看到实心、能自己取消；
 *    而「本地删了、平台还留着」会让**下一次点♥️直接判断错**（本地以为没收藏、
 *    平台其实是已收藏），越用越乱；
 * 3. **手动批量移除是真实入口**：「我喜欢」里多选 → 批量移除是接上了的按钮
 *    （`MusicSheetlikeView` 的 `onBatchRemove`），200 首足够覆盖正常手动操作；
 *    极端全选（几百上千首）仍然受限 —— 那已经不是「逐首表达不喜欢」。
 *
 * ⚠️ **别把它改回和 {@link MAX_PLATFORM_SYNC_BATCH} 一样大**：那会让「批量移除 >20 首」
 * 重新变成「本地删了、平台不动」，而这个 bug 曾经因为闸不分方向而**假装修好了**。
 */
export const MAX_PLATFORM_UNSYNC_BATCH = 200;

/**
 * 批量触发（**fire-and-forget**）：给「收藏 / 取消收藏」的落库点用。
 *
 * 四个设计点：
 * 1. **返回 `void` 而不是 Promise**：调用方（`addMusicToFavorite`）必须无法 `await` 它，
 *    这样「同步」永远不会拖慢 UI，也不会把失败冒泡成「收藏失败」；
 * 2. **每首歌各自一条**：跨平台歌单（一次收藏 10 首，wy / tx 混着）要各写各的平台；
 * 3. **上限按方向分**：加收藏 `{@link MAX_PLATFORM_SYNC_BATCH}`（20）/ 取消收藏
 *    `{@link MAX_PLATFORM_UNSYNC_BATCH}`（200），超限**整批跳过**；未超限时**串行**执行，
 *    不并发打平台（见两个常量各自的说明）；
 * 4. **失败什么都不做**：本地收藏已经在写库那一步成功了，**绝不回滚**
 *    （回滚会把「平台风控」这种外部问题变成「本地收藏也没了」）。
 *
 * ## 与跨平台兜底的关系（T05）
 *
 * 每首歌走 {@link syncLikedToPlatformWithFallback}：兜底开关打开时，自身平台写不进去
 * 会按 {@link LIKE_FALLBACK_ORDER} 依次试其它平台；关掉时它内部直接退化成
 * {@link syncLikedToPlatform}（= 1.1.x 行为），**只是一个 `if` 的差别，没有第二条并发链**。
 *
 * 批量场景的额外成本是可控的：只有**写失败**的歌才会去搜下一家（写成功就停），
 * 而上限闸（20 / 200）已经把「几千首备份恢复」挡在门外。
 *
 * @param songs 刚被收藏 / 取消收藏的歌曲（`platform` + `id` 必填，`title` / `artist` /
 *   `duration` 用于跨平台匹配；缺了就只会试自身平台）
 * @param liked `true` = 加收藏；`false` = 取消收藏
 * @param options `notify` = 是否提示（只有用户主动点♥️才为 true）
 * @param deps 依赖（单测注入；默认走真实配置 + 渲染桥 + toast）
 */
export function syncFavoriteBatchToPlatform(
    songs: ReadonlyArray<ILikeSyncMatchSongLike>,
    liked: boolean,
    options: { notify?: boolean } = {},
    deps: ILikeSyncDeps = getDefaultDeps(),
): void {
    const list = songs.filter((song) => Boolean(song));
    if (list.length === 0) {
        return;
    }
    /**
     * 方向 → 上限的**一张映射**，不写成两个 `if`：将来加第三个方向（或改成按平台）
     * 时只改这一处，不会漏改某支分支。
     */
    const limit = liked ? MAX_PLATFORM_SYNC_BATCH : MAX_PLATFORM_UNSYNC_BATCH;
    if (list.length > limit) {
        // 加收藏：批量恢复 / 整单导入不碰平台账号（防风控，也防止把「恢复备份」误读成「批量点赞」）
        // 取消收藏：极端全选同理（正常手动批量移除在 200 以内）
        return;
    }
    const notify = options.notify === true;
    /**
     * **串行**遍历：并发发 20 个写请求在平台侧就是一次小型刷接口，
     * 串行只多几百毫秒，但风控面小得多，而且顺序可预测（便于排查）。
     * 整段包在 IIFE 里是因为函数本身必须同步返回 `void`。
     */
    void (async () => {
        const likedSource = getLikedSourceModule();
        for (const song of list) {
            const meta = metaOf(song);
            const songKey = likedSource.likedSourceSongKey(song);
            /** 这首歌**实际写成功**的平台（跨平台兜底成功时是兜底到的那家，不是自身平台） */
            let landed: string | null = null;
            /**
             * 包一层 `setSongLiked`：把「真正落地的平台」记下来。
             *
             * 为什么不改 `ILikeSyncOutcome`：那条返回链被「最新意图胜出」的用例严格断言过，
             * 多一个字段会让一批 `deepEqual` 变成脆断言；而「落地平台」只有这里需要，
             * 用装饰依赖收口成本最低。
             */
            const recordingDeps: ILikeSyncDeps = {
                ...deps,
                setSongLiked: async (platform, songId, targetLiked, writeMeta) => {
                    const result = await deps.setSongLiked(platform, songId, targetLiked, writeMeta);
                    if (result && result.ok) {
                        landed = platform;
                    }
                    return result;
                },
            };
            await syncLikedToPlatformWithFallback(
                {
                    platform: typeof song.platform === "string" ? song.platform : "",
                    songId:
                        song.id === undefined || song.id === null || song.id === ""
                            ? ""
                            : String(song.id),
                    liked,
                    notify,
                    // 匹配用的曲目信息（兜底一定要有歌名 + 歌手 + 时长才不会配错歌）
                    ...(typeof song.title === "string" ? { title: song.title } : {}),
                    ...(typeof song.artist === "string" ? { artist: song.artist } : {}),
                    ...(typeof song.duration === "number" && Number.isFinite(song.duration)
                        ? { duration: song.duration }
                        : {}),
                    ...(meta ? { meta } : {}),
                },
                recordingDeps,
            );
            /**
             * 记「平台」列的显示来源（见 `liked-source.ts` / `liked-source-record.ts`）：
             * - 加收藏：写到哪家就记哪家；**一个请求都没发 / 全部失败** → 记 `md`
             *   （规则 c：没有同步到任何平台时显示 MeloDock 图标）；
             * - 取消收藏：歌已经不在「我喜欢」里，记录没有意义 → 忘掉。
             */
            if (!songKey || songKey.startsWith(":") || songKey.endsWith(":")) {
                continue;
            }
            if (liked) {
                getDefaultLikedSourceRecords().remember(songKey, landed ?? likedSource.LIKE_SOURCE_MD);
            } else {
                getDefaultLikedSourceRecords().forget(songKey);
            }
        }
    })();
}

/**
 * 惰性取 `liked-source` 模块（**不要在顶层 import**）。
 *
 * `liked-source.ts` 在模块初始化时就要读 {@link LIKE_SYNC_PLATFORMS}，而它自己 import 的
 * 是本文件 —— 顶层互相 import 会形成环：本文件先被求值时 `LIKE_SYNC_PLATFORMS` 还处在
 * TDZ，`[...LIKE_SYNC_PLATFORMS]` 会直接抛 `ReferenceError`。惰性 require 把这条边
 * 挪到「真正点♥️时」，那时两个模块都初始化完了。
 *
 * @returns `liked-source` 模块
 */
function getLikedSourceModule(): typeof import("./liked-source") {
    if (!likedSourceModuleCache) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        likedSourceModuleCache = require("./liked-source") as typeof import("./liked-source");
    }
    return likedSourceModuleCache;
}

/** `liked-source` 模块缓存（见 {@link getLikedSourceModule}） */
let likedSourceModuleCache: typeof import("./liked-source") | null = null;

/**
 * 造默认依赖。
 *
 * 三个 `require` 全部**惰性**：
 * - `@shared/app-config/renderer` 与 `@shared/platform-adapter/renderer` 在模块顶层就摸
 *   `window[...]`，`node:test` 里加载会直接炸；
 * - `react-toastify` / `i18next` 属于渲染层运行时，单测不需要。
 *
 * @returns 生产依赖
 */
export function createDefaultDeps(): ILikeSyncDeps {
    return {
        isEnabled: () => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const appConfig = require("@shared/app-config/renderer").default as typeof import("@shared/app-config/renderer").default;
            // 缺省（旧配置文件没有这个键）视为**开启**：与默认值一致
            return appConfig.getConfig("playMusic.syncFavoriteToPlatform") !== false;
        },
        setSongLiked: async (
            platform: LikeSyncPlatform,
            songId: string,
            liked: boolean,
            meta?: ISetSongLikedMetaLike,
        ): Promise<ISetSongLikedResult> => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const bridge = require("@shared/platform-adapter/renderer").default as typeof import("@shared/platform-adapter/renderer").default;
            return bridge.setSongLiked(platform as SheetPlatform, songId, liked, meta);
        },
        notify: (
            level: "success" | "warn",
            messageKey: LikeSyncMessageKey,
            platform: LikeSyncPlatform,
        ): void => {
            try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
                const { toast } = require("react-toastify") as typeof import("react-toastify");
                // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
                const i18nextModule = require("i18next") as typeof import("i18next") & {
                    default?: typeof import("i18next").default;
                };
                const i18n = i18nextModule.default ?? i18nextModule;
                const text = i18n.t(messageKey, {
                    platform: i18n.t(`like_sync.platform.${platform}`),
                });
                if (level === "success") {
                    toast.success(text);
                } else {
                    toast.warn(text);
                }
            } catch {
                // 提示失败绝不能影响收藏本身（控制台都不打，避免噪音）
            }
        },
        isFallbackEnabled: (): boolean => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const appConfig = require("@shared/app-config/renderer").default as typeof import("@shared/app-config/renderer").default;
            // 缺省（旧配置文件没有这个键）视为**开启**：与 `default-app-config` 的默认值一致
            return appConfig.getConfig("playMusic.likeFallbackToOtherPlatforms") !== false;
        },
        mirror: getDefaultLikeFallbackMirror(),
        matchToPlatform: async (
            song: ILikeSyncMatchSongLike,
            platform: LikeFallbackPlatform,
        ): Promise<ILikeFallbackMatchOutcome> => {
            /**
             * 判定只走 `cross-match` 的 {@link matchMusicItem}（三条件硬判定），
             * 这里**只注入「怎么搜」**，不参与任何判定 —— 判定散成两份迟早写歪。
             */
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const crossMatchModule = require("@shared/lx-runtime/main/cross-match") as typeof import("@shared/lx-runtime/main/cross-match");
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const bridge = require("@shared/platform-adapter/renderer").default as typeof import("@shared/platform-adapter/renderer").default;
            const result = await crossMatchModule.matchMusicItem(song, platform, {
                search: async (target: string, keyword: string, limit: number) => {
                    const pages = await bridge.searchPlatform(target as SheetPlatform, keyword, 1);
                    const songs = Array.isArray(pages) && pages.length > 0 ? pages[0].songs ?? [] : [];
                    const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 5;
                    return songs
                        .slice(0, max)
                        .filter((item) => Boolean(item) && Boolean(item.id))
                        .map((item) => ({
                            id: String(item.id),
                            title: String(item.title ?? ""),
                            artist: String(item.artist ?? ""),
                            duration: typeof item.duration === "number" ? item.duration : undefined,
                            album: typeof item.album === "string" ? item.album : undefined,
                        }));
                },
            });
            return {
                matchedId: result?.matched ? String(result.matched.id) : null,
                reason: result?.message,
            };
        },
        isPlatformUsable: async (platform: LikeFallbackPlatform): Promise<boolean> => {
            try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
                const auth = require("@shared/platform-auth/renderer").default as typeof import("@shared/platform-auth/renderer").default;
                const accounts = await auth.getAccounts();
                const account = (accounts ?? []).find((item) => item?.platform === platform);
                // 账号列表里没有这家 / 状态不是已登录 → 记忆失效（回到正常兜底顺序）
                return account ? account.status === "loggedIn" : false;
            } catch {
                // 探不到就**不否决**：真实的失败会由写请求回答（`not_logged_in` 时再清记忆）
                return true;
            }
        },
    };
}

/**
 * 取默认依赖（懒构造，进程内只造一次）。
 *
 * @returns 默认依赖
 */
function getDefaultDeps(): ILikeSyncDeps {
    if (!defaultDepsCache) {
        defaultDepsCache = createDefaultDeps();
    }
    return defaultDepsCache;
}
