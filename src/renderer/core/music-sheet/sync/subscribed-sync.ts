/**
 * @file renderer/core/music-sheet/sync/subscribed-sync.ts
 * @description
 * **订阅歌单的一次同步动作**（依赖注入的单一职责函数，零 store / 零 Dexie / 零 React）。
 *
 * ## 为什么把这条路径抽成一个文件
 * 以前「同步订阅歌单」只存在于 `views/music-sheet-view/local-sheet/index.tsx` 的
 * `useEffect` 里，而且失败被 `catch {}` 静默吞掉：`syncStatus` / `syncError` / `lastSyncedAt`
 * 三个字段没有任何**写**的入口，UI 也就无人可读。后来「启动 / 打开歌单 / 页面手动更新」
 * 三处触发要复用同一个动作，所以这里把它做成「传 deps 进来、返回结构化结果」的纯编排，
 * 三处入口共用，单测也能脱离 `window` 直接跑。
 *
 * ## 三条不可破坏的规则（用户语义）
 * 1. **`allowEmpty` 恒为 `false`**：解析失败最常见的表现就是「成功返回空数组」，
 *    此时清空歌单等于把用户已看到的内容删光。空结果必须落成 `empty` + `emptyResult`。
 * 2. **失败时绝不写 `syncedAt`**：`lastSyncedAt` 的语义是「最近一次**成功**同步时间」，
 *    失败时传 `syncedAt` 会让「上次同步 3 分钟前」变成谎话。
 * 3. **成功路径不重复写状态**：内容写入走 `upsertSubscribedSheet` →
 *    `replaceSheetMusicList({ syncState: { status: "ok", syncedAt } })`，
 *    状态与内容在同一次事务里落库；再补一次 `updateSyncState` 只会多一次写入。
 *
 * ## feed 订阅（`melodock://feed/...`）
 *
 * ⚠️ **仅历史兼容**：按产品裁决（2026-11-08），每日推荐 / 热歌 / 新歌只能收藏为快照、
 * 不再提供订阅入口，因此不会再有新的 `melodock://feed` 订阅产生（详见分支处注释）。
 *
 * 「每日推荐 / 热歌 / 新歌」这类栏目不是某个平台的歌单，没有 `sourceListId`，
 * 也不能走 `parseSheet`。它们用固定格式的伪 URL 表示订阅源：
 *
 * ```text
 * melodock://feed/<kind>/<platforms 逗号分隔>/<size>
 * 例：melodock://feed/daily/wy,tx/30
 * ```
 *
 * 同步时**必须 `bypassCache: true`**：`loadFeed` 自带 10 分钟内存缓存，
 * 不绕过的话用户点了「更新」拿到的还是十分钟前那份内容，形同虚设。
 *
 * ## 榜单订阅（`melodock://toplist/...`）
 *
 * ⚠️ **仅历史兼容**：排行榜同样是周期性内容，按产品裁决（2026-11-08）只能收藏为快照、
 * 不再提供订阅入口（详见分支处注释）。
 *
 * 榜单也不是可直接 `parseSheet` 的链接，而且比 feed 多一维（哪个平台的哪个榜单）：
 *
 * ```text
 * melodock://toplist/<platform>/<encodeURIComponent(id)>
 * 例：melodock://toplist/wy/3778678
 * ```
 *
 * 生成侧在 `save-as` 的 `buildToplistSourceUrl`（前缀字面量也只在那里定义一份），
 * 拉取走 `deps.fetchToplistSongs`（内部自己翻页到 `isEnd`）。
 * 空结果的保护与其它分支一致：`allowEmpty` 恒 false。
 *
 * ## 直取平台订阅（`melodock://sheet/...`）—— **在用**，不是历史兼容
 *
 * 波点（`bodian`）没有可解析的公开歌单链接（`parseSheet` 恒 `WJ-2004`），
 * 但适配器能按「平台 + id」直取（`getSheetDetail`）。这类订阅的源地址是：
 *
 * ```text
 * melodock://sheet/<platform>/<encodeURIComponent(id)>
 * 例：melodock://sheet/bodian/8002
 * ```
 *
 * 生成 / 解析都在 `../sheet-url`（`buildDirectSheetSourceUrl` / `parseDirectSheetSourceUrl`），
 * 拉取走 `deps.fetchSheetDetail`（生产 = `PlatformAdapter.getSheetDetail`）。
 *
 * ⚠️ 它**不能**走 `parseSheet`（波点那边会抛错），也**不能**被
 * `isLegacyPseudoSourceUrl` 判成停用伪协议（那会让同步决策层直接 skip）——
 * 所以前缀必须是独立的 `melodock://sheet/`，别把三类伪协议混成一个函数。
 */

import {
    isFeedKind,
    normalizeFeedSize,
    type FeedKind,
} from "@renderer/core/home-feed/merge";
import { isFeedPlatform, type FeedPlatform } from "@renderer/core/home-feed/platforms";
import { onlinePlatformLabel } from "@/common/constant";
import { TOPLIST_SOURCE_URL_PREFIX } from "../save-as";
import {
    DIRECT_SHEET_SOURCE_PREFIX,
    parseDirectSheetSourceUrl,
} from "../sheet-url";
import type {
    IReplaceSheetMusicListResult,
    ISheetSyncStatePatch,
} from "../backend/write-service";
import {
    DEFAULT_SYNC_SHRINK_THRESHOLD,
    normalizeSyncShrinkThreshold,
    type IShrinkGuardItem,
} from "./shrink-guard";

/** feed 订阅源的地址前缀（固定格式见文件头注释） */
export const FEED_SOURCE_PREFIX = "melodock://feed/";

/**
 * 榜单订阅源的地址前缀。
 *
 * 字面量本身定义在 `../save-as`（生成与解析必须同一个出处），这里重导出一份，
 * 方便调用方只 import 同步器就能做「是不是榜单地址」的判断。
 */
export const TOPLIST_SOURCE_PREFIX = TOPLIST_SOURCE_URL_PREFIX;

/**
 * 地址是否属于「**已停用**的伪协议订阅源」（`melodock://feed/...` / `melodock://toplist/...`）。
 *
 * ⚠️ 仅历史兼容：产品裁决（2026-11-08）之后，每日推荐 / 热歌 / 新歌 / 排行榜只能收藏为快照、
 * 不再提供订阅入口，因此这两类订阅不会再新增。库里若还留着旧行，
 * **调度层会直接跳过、不发请求**（策略在 `sync/index.ts` 的 `syncOneSheet`）。
 *
 * 这个函数只做判定，**不削弱** `syncSubscribedSheet` 的能力：它仍然能同步这类地址
 * （用户打开历史歌单时的即时刷新、以及单测都依赖这一点）。
 *
 * @param sourceUrl 订阅源地址
 *
 * @example
 * isLegacyPseudoSourceUrl("melodock://feed/daily/wy,tx/30") // true
 * isLegacyPseudoSourceUrl("https://music.163.com/playlist?id=1") // false（真实订阅，照常同步）
 */
export function isLegacyPseudoSourceUrl(sourceUrl?: string): boolean {
    if (typeof sourceUrl !== "string") {
        return false;
    }
    const trimmed = sourceUrl.trim().toLowerCase();
    if (!trimmed) {
        return false;
    }
    return trimmed.startsWith(FEED_SOURCE_PREFIX) || trimmed.startsWith(TOPLIST_SOURCE_PREFIX);
}

/**
 * feed 订阅源允许的最大条数。
 *
 * 与 `normalizeFeedSize` 的上限（100）保持一致：`getFeed` 单平台内部也会钳制到 100，
 * 存一个更大的数字进 URL 只会让「歌单里有几首歌」与「实际能取到几首」对不上。
 */
const FEED_SOURCE_MAX_SIZE = 100;

/** 同步动作需要的最小歌单信息（结构化类型，不绑死 `IDBMusicSheetItem`） */
export interface ISubscribedSyncSheetLike {
    /** 歌单 id */
    id: string;
    /** 歌单类型：只有 `subscribed` 会同步 */
    type?: SheetType;
    /** 订阅源链接原文（用户粘贴的那串，或 `melodock://feed/...`） */
    sourceUrl?: string;
    /** 订阅源平台（wy / tx …） */
    sourcePlatform?: OnlinePlatform;
    /** 远端歌单 id */
    sourceListId?: string;
    /** 歌单名（feed 订阅同步时原样写回，用于保持标题） */
    title?: string;
}

/** `syncSubscribedSheet` 的依赖（生产实现见 `sync/index.ts`，单测注入假实现） */
export interface ISubscribedSyncDeps {
    /** 解析歌单 / 单曲链接（`PlatformAdapter.parseSheet`） */
    parseSheet: (url: string) => Promise<unknown>;
    /** 加载首页 feed（feed 订阅分支使用，**生产必须透传 `bypassCache: true`**） */
    loadFeed?: (
        kind: string,
        size: number,
        opts: { platforms: string[]; bypassCache: true },
    ) => Promise<{ songs: IMusic.IMusicItem[] }>;
    /**
     * 拉取一个榜单的全量曲目（榜单订阅分支使用）。
     *
     * 生产实现是 `core/music-sheet/save-as` 的 `fetchToplistSongs`（自带翻页护栏）。
     * 缺失时榜单订阅会落 `failed / unknown` +「榜单同步未配置」，而不是静默不做事。
     */
    fetchToplistSongs?: (input: { platform: string; id: string }) => Promise<IMusic.IMusicItem[]>;
    /**
     * 按「平台 + id」直取一张歌单（`melodock://sheet/...` 分支使用）。
     *
     * 生产实现是 `PlatformAdapter.getSheetDetail`（当前只有波点需要：
     * 它没有可解析的公开链接）。缺失时直取订阅会落 `failed / unknown`
     * +「在线歌单直取未配置」，而不是静默不做事。
     */
    fetchSheetDetail?: (input: {
        platform: string;
        id: string;
    }) => Promise<ISubscribedSheetDetailLike | null | undefined>;
    /** 创建或更新订阅歌单（唯一的内容写入入口） */
    upsertSubscribedSheet: (input: unknown) => Promise<{
        sheetId: string;
        created: boolean;
        replace?: IReplaceSheetMusicListResult;
    }>;
    /** 只写同步状态（失败态专用；**不传 `syncedAt`**） */
    updateSyncState: (sheetId: string, patch: ISheetSyncStatePatch) => Promise<boolean>;
    /**
     * 读取「同步减少保护」阈值（W5）。
     *
     * - 缺省（单测 / 旧调用方）→ **不启用减少保护**，行为与改造前一致；
     * - 生产实现读 `playMusic.syncShrinkThreshold`（默认 5，`<= 0` 关闭保护）。
     */
    readShrinkThreshold?: () => number;
    /** 当前时间戳（便于测试） */
    now?: () => number;
}

/** 单次同步的结果分类 */
export type SheetSyncOutcomeKind =
    | "ok"
    | "empty"
    | "skipped"
    | "rateLimited"
    | "authFailed"
    | "failed"
    /**
     * **减少保护命中**（W5）：平台返回非空，但本地会被删掉的数量达到阈值。
     *
     * 写入层一行都没写、`syncedAt` 也没写；上层（`sync/index.ts`）决定：
     * 手动「更新」→ 弹窗让用户选「本地保留 / 按平台删除」；
     * 自动（启动 / 打开）→ 不弹、不删，标成 `shrinkSkipped`。
     */
    | "confirmDecrease";

/** 单次同步的结构化结果（调度器据此决定退避策略） */
export interface ISheetSyncOutcome {
    /** 结果分类 */
    kind: SheetSyncOutcomeKind;
    /** 歌单 id（`upsertSubscribedSheet` 去重后可能与入参不同） */
    sheetId: string;
    /** 面向用户的中文失败原因（成功 / 跳过时为空） */
    error?: string;
    /** 诊断用的失败类型 */
    errorKind?: SheetSyncErrorKind;
    /** 内容是否变化（有歌进 / 有歌出）—— 聚合订阅据此决定要不要重算 */
    changed?: boolean;
    /** 新增条数 */
    added?: number;
    /** 移除条数 */
    removed?: number;
    /** 写入后的歌曲数 */
    total?: number;
    /** 跳过 / 空结果的原因（诊断用英文 key） */
    reason?: string;
    /** 减少保护命中时：本地会少掉的条目（带标题，供确认弹窗） */
    removedItems?: IShrinkGuardItem[];
    /** 减少保护命中时：本地合法引用条数 */
    localCount?: number;
    /** 减少保护命中时：平台返回去重后的条数 */
    remoteCount?: number;
}

/** 失败分类结果 */
export interface ISyncErrorClassification {
    /** 失败类型 */
    kind: SheetSyncErrorKind;
    /** 面向用户的中文文案（含可操作建议，**不含堆栈**） */
    message: string;
}

/** 解析出来的 feed 订阅源 */
export interface IFeedSource {
    /** 栏目 */
    kind: FeedKind;
    /** 平台列表（顺序即 URL 里的顺序，已去重） */
    platforms: FeedPlatform[];
    /** 每次同步取多少首 */
    size: number;
}

/** 解析出来的榜单订阅源 */
export interface IToplistSource {
    /** 平台 key（wy / tx / kg / kw / qishui；不在这里做白名单校验，拉取侧兜底） */
    platform: string;
    /** 榜单 id（已 URI 解码） */
    id: string;
}

/** `parseSheet` 返回结构里我们用到的字段（结构化类型，避免 import 主进程模块） */
interface IParsedSheetLike {
    kind?: string;
    sheet?: {
        platform?: string;
        id?: string;
        title?: string;
        artwork?: string;
        description?: string;
        songCount?: number;
        songs?: unknown;
    };
}

/**
 * 适配器 `getSheetDetail` 返回结构里我们用到的字段（结构化类型，避免 import 主进程模块）。
 *
 * 与 {@link IParsedSheetLike} 的 `sheet` 同形 —— 两条通道给的都是「一张远端歌单」。
 */
export interface ISubscribedSheetDetailLike {
    /** 平台（适配器返回的，等于请求时的平台） */
    platform?: string;
    /** 平台侧歌单 id */
    id?: string;
    /** 歌单标题 */
    title?: string;
    /** 封面 */
    artwork?: string;
    /** 简介 */
    description?: string;
    /** 平台声明的曲目数 */
    songCount?: number;
    /** 曲目（`IRemoteSong[]`，与 `IMusic.IMusicItem` 兼容） */
    songs?: unknown;
}

/** 各类失败的用户文案（一句中文 + 可操作建议，禁止把堆栈塞给用户） */
const FAILURE_MESSAGE = {
    parseFailed: "同步失败：订阅链接无法识别成歌单，请重新粘贴歌单链接，或删除该订阅后重新添加",
    parseFailedSong: "同步失败：这个链接被识别成了单曲而不是歌单，请检查订阅来源",
    emptyResult: "本次未获取到歌曲，已保留原内容",
    authFailed: "同步失败：需要登录对应平台账号才能读取该歌单，请到「设置 → 账号」登录后重试",
    rateLimited: "同步失败：请求过于频繁被平台限流，已自动放慢同步频率，稍后重试",
    unknown: "同步失败：网络异常或平台接口变动，稍后会自动重试",
    toplistNotConfigured: "同步失败：榜单同步未配置",
    directSourceNotConfigured: "同步失败：在线歌单直取未配置",
} as const;

/**
 * 平台 key → 中文名（用于面向用户的错误文案）。
 *
 * 不在 `onlinePlatformLabel` 里的值（插件平台 / 脏数据）原样回显，
 * 不能因为这个守卫而把同步打断。
 *
 * @param platform 平台 key
 */
function platformLabel(platform: string): string {
    return (onlinePlatformLabel as Record<string, string>)[platform] ?? platform;
}

/**
 * 把 `unknown` 错误压成一段可判定的文本（消息 + 错误码）。
 *
 * 只取 `message` / `code`，**不取 stack**：调用方要么展示给用户，要么打日志，
 * 两者都不需要堆栈里的函数名。
 *
 * @param error 任意抛出物
 */
function stringifyError(error: unknown): string {
    if (!error) {
        return "";
    }
    if (typeof error === "string") {
        return error;
    }
    if (error instanceof Error) {
        const code = (error as Error & { code?: unknown }).code;
        return typeof code === "string" ? `${error.message} ${code}` : error.message;
    }
    if (typeof error === "object") {
        const record = error as { message?: unknown; code?: unknown };
        const parts: string[] = [];
        if (typeof record.message === "string") {
            parts.push(record.message);
        }
        if (typeof record.code === "string") {
            parts.push(record.code);
        }
        return parts.join(" ");
    }
    return String(error);
}

/**
 * 失败分类：把平台 / 请求层的错误归一成 `SheetSyncErrorKind`。
 *
 * 判定顺序（先窄后宽，避免「429 里带了个 login 字样」被误判成登录失败）：
 * 1. 错误码 `WJ-2003`（平台要求登录）→ `authFailed`；
 * 2. 文案命中登录 / 401 / 403 → `authFailed`；
 * 3. 文案命中 429 / 太频繁 / too many / rate limit → `rateLimited`；
 * 4. 其余 → `unknown`。
 *
 * @param error 任意抛出物
 * @returns 失败类型 + 面向用户的中文文案
 *
 * @example
 * classifySyncError(Object.assign(new Error("需要登录"), { code: "WJ-2003" })).kind === "authFailed";
 * classifySyncError(new Error("HTTP 429 too many requests")).kind === "rateLimited";
 */
export function classifySyncError(error: unknown): ISyncErrorClassification {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    const text = stringifyError(error);

    if (code === "WJ-2003") {
        return { kind: "authFailed", message: FAILURE_MESSAGE.authFailed };
    }
    if (/登录|未登录|login|401|403/i.test(text)) {
        return { kind: "authFailed", message: FAILURE_MESSAGE.authFailed };
    }
    if (/429|太频繁|too many|rate limit/i.test(text)) {
        return { kind: "rateLimited", message: FAILURE_MESSAGE.rateLimited };
    }
    return { kind: "unknown", message: FAILURE_MESSAGE.unknown };
}

/**
 * 生成 feed 订阅源地址。
 *
 * @param input 栏目 / 平台列表 / 每次条数
 * @returns 形如 `melodock://feed/daily/wy,tx/30`
 * @throws {Error} 栏目非法或没有任何支持 feed 的平台（这类错误在**订阅时**就该暴露，
 *   否则会存进库里变成一条永远同步失败的订阅）
 */
export function buildFeedSourceUrl(input: {
    kind: string;
    platforms: readonly string[];
    size: number;
}): string {
    if (!isFeedKind(input?.kind)) {
        throw new Error(`无法生成订阅地址：未知的 feed 栏目「${String(input?.kind)}」`);
    }
    const platforms: FeedPlatform[] = [];
    for (const platform of input.platforms ?? []) {
        if (isFeedPlatform(platform) && !platforms.includes(platform)) {
            platforms.push(platform);
        }
    }
    if (!platforms.length) {
        throw new Error("无法生成订阅地址：至少需要一个支持 feed 的平台（wy / tx / kg）");
    }
    const size = normalizeFeedSize(input.size);
    return `${FEED_SOURCE_PREFIX}${input.kind}/${platforms.join(",")}/${size}`;
}

/**
 * 解析 feed 订阅源地址。
 *
 * 格式固定：`melodock://feed/<kind>/<platforms 逗号分隔>/<size>`，三段都必须合法；
 * 任何一段不对就返回 `null`（调用方据此落 `parseFailed`，**不要抛错**：
 * 一条脏 URL 不该让整轮同步崩掉）。
 *
 * @param url 订阅源地址
 * @returns 解析结果；不是合法 feed 地址时 `null`
 *
 * @example
 * parseFeedSourceUrl("melodock://feed/daily/wy,tx/30");
 * // { kind: "daily", platforms: ["wy", "tx"], size: 30 }
 */
export function parseFeedSourceUrl(url: string): IFeedSource | null {
    if (typeof url !== "string") {
        return null;
    }
    const trimmed = url.trim();
    if (!trimmed.toLowerCase().startsWith(FEED_SOURCE_PREFIX)) {
        return null;
    }
    const segments = trimmed.slice(FEED_SOURCE_PREFIX.length).split("/");
    if (segments.length !== 3) {
        return null;
    }
    const [rawKind, rawPlatforms, rawSize] = segments;
    if (!isFeedKind(rawKind)) {
        return null;
    }
    const platforms: FeedPlatform[] = [];
    for (const raw of rawPlatforms.split(",")) {
        const platform = raw.trim();
        if (!platform) {
            continue;
        }
        if (!isFeedPlatform(platform)) {
            return null;
        }
        if (!platforms.includes(platform)) {
            platforms.push(platform);
        }
    }
    if (!platforms.length) {
        return null;
    }
    const size = Number(rawSize.trim());
    if (!Number.isInteger(size) || size <= 0 || size > FEED_SOURCE_MAX_SIZE) {
        return null;
    }
    return { kind: rawKind, platforms, size };
}

/**
 * 解析榜单订阅源地址。
 *
 * 格式固定：`melodock://toplist/<platform>/<encodeURIComponent(id)>`。
 * 去掉前缀后**必须正好两段**（platform / id），任何一段为空就返回 `null`
 * （调用方据此落 `parseFailed`，**不要抛错**：一条脏 URL 不该让整轮同步崩掉）。
 *
 * `id` 段要 URI 解码（生成侧编码过，见 `save-as` 的 `buildToplistSourceUrl`）；
 * 解码失败（非法 `%` 序列）同样按非法地址处理。
 *
 * @param url 订阅源地址
 * @returns 解析结果；不是合法榜单地址时 `null`
 *
 * @example
 * parseToplistSourceUrl("melodock://toplist/wy/3778678");
 * // { platform: "wy", id: "3778678" }
 */
export function parseToplistSourceUrl(url: string): IToplistSource | null {
    if (typeof url !== "string") {
        return null;
    }
    const trimmed = url.trim();
    if (!trimmed.toLowerCase().startsWith(TOPLIST_SOURCE_PREFIX)) {
        return null;
    }
    const segments = trimmed.slice(TOPLIST_SOURCE_PREFIX.length).split("/");
    if (segments.length !== 2) {
        return null;
    }
    const rawPlatform = segments[0].trim();
    if (!rawPlatform) {
        return null;
    }
    let id: string;
    try {
        id = decodeURIComponent(segments[1]).trim();
    } catch {
        // `%` 后面不是合法转义（例如用户手敲了个 "%zz"）
        return null;
    }
    if (!id) {
        return null;
    }
    return { platform: rawPlatform, id };
}

/**
 * 过滤出「能被差集写入接受」的歌曲（`platform` / `id` 都得是非空字符串）。
 *
 * 存在的意义：`replaceSheetMusicList` 只按 `platform + id` 算差集，
 * 一条脏数据（缺 id）会被静默丢掉。如果上游整批都是脏数据，
 * 「非空输入」就绕过了空结果保护，直接把歌单清空。这里先过滤，
 * 过滤完为空就走 `emptyBlocked` 保护分支。
 *
 * @param songs 解析结果里的歌曲字段（类型未知）
 */
function toMusicItems(songs: unknown): IMusic.IMusicItem[] {
    if (!Array.isArray(songs)) {
        return [];
    }
    const result: IMusic.IMusicItem[] = [];
    for (const song of songs) {
        if (!song || typeof song !== "object") {
            continue;
        }
        const item = song as { platform?: unknown; id?: unknown };
        if (typeof item.platform !== "string" || !item.platform) {
            continue;
        }
        if (typeof item.id !== "string" || !item.id) {
            continue;
        }
        result.push(song as IMusic.IMusicItem);
    }
    return result;
}

/**
 * 解析本次同步要传给写入层的减少保护参数。
 *
 * - `deps.readShrinkThreshold` 缺省 → `undefined`（**不启用**，保持旧行为；
 *   单测与历史调用方都走这条路）；
 * - 配置读取抛错 → 回退默认阈值（保护仍然生效，不能因为读配置失败就放开删除）；
 * - `<= 0` 由 `evaluateSyncShrink` 解释为关闭保护。
 *
 * @param deps 同步依赖
 */
function resolveShrinkGuard(
    deps: ISubscribedSyncDeps,
): { threshold: number } | undefined {
    if (!deps.readShrinkThreshold) {
        return undefined;
    }
    try {
        return {
            threshold: normalizeSyncShrinkThreshold(deps.readShrinkThreshold()),
        };
    } catch {
        return { threshold: DEFAULT_SYNC_SHRINK_THRESHOLD };
    }
}

/**
 * 写失败态并返回结构化结果。
 *
 * **永远不传 `syncedAt`**：失败不是一次成功同步（见文件头规则 2）。
 * 状态写入本身的失败也不能盖掉原始失败原因，所以这里吞掉写库异常。
 *
 * @param deps 依赖
 * @param sheetId 歌单 id
 * @param errorKind 失败类型
 * @param message 面向用户的中文文案
 * @param kind 结果分类（默认 `failed`，空结果传 `empty`）
 */
async function recordFailure(
    deps: ISubscribedSyncDeps,
    sheetId: string,
    errorKind: SheetSyncErrorKind,
    message: string,
    kind: SheetSyncOutcomeKind = "failed",
): Promise<ISheetSyncOutcome> {
    try {
        await deps.updateSyncState(sheetId, { status: "failed", error: message, errorKind });
    } catch {
        // 状态没写进去不影响「这次同步失败了」这个事实，继续把结果返回给上层
    }
    return { kind, sheetId, error: message, errorKind };
}

/**
 * 把 `upsertSubscribedSheet` 的写入结果翻译成同步结果。
 *
 * 三态口径：
 * - `ok && total > 0` → `ok`（带上 changed / added / removed / total）；
 * - `reason === "emptyBlocked"` → `empty`（空结果保护生效，内容原样保留）；
 * - 其余 `ok === false` → `failed`（歌单不存在 / 事务异常等）。
 *
 * @param deps 依赖
 * @param upsert `upsertSubscribedSheet` 的返回
 * @param targetSheetId 失败时要写状态的歌单 id
 */
async function mapUpsertResult(
    deps: ISubscribedSyncDeps,
    upsert: { sheetId: string; created: boolean; replace?: IReplaceSheetMusicListResult },
    targetSheetId: string,
): Promise<ISheetSyncOutcome> {
    const replace = upsert.replace;
    const sheetId = upsert.sheetId || targetSheetId;

    if (!replace) {
        // 没传 `musicList` 就不会有内容写入结果，正常路径不会走到这里
        return { kind: "ok", sheetId, changed: false, total: 0 };
    }

    if (replace.ok && replace.total > 0) {
        return {
            kind: "ok",
            sheetId,
            changed: replace.changed,
            added: replace.added,
            removed: replace.removed,
            total: replace.total,
        };
    }

    if (replace.reason === "shrinkBlocked") {
        // 减少保护命中：写入层一行没写、`syncedAt` 也没写。
        // 这里**不能**调用 `recordFailure` —— 这不是失败，只是等用户确认。
        return {
            kind: "confirmDecrease",
            sheetId,
            removed: replace.removed,
            removedItems: replace.removedItems,
            localCount: replace.localCount,
            remoteCount: replace.remoteCount,
        };
    }

    if (replace.reason === "emptyBlocked") {
        return recordFailure(
            deps,
            sheetId,
            "emptyResult",
            FAILURE_MESSAGE.emptyResult,
            "empty",
        );
    }

    return recordFailure(deps, sheetId, "unknown", FAILURE_MESSAGE.unknown, "failed");
}

/**
 * **同步一个订阅歌单**（启动批次 / 打开歌单 / 页面手动「更新」三处触发共用）。
 *
 * ⚠️ 本文件只负责「一次同步动作」；**什么时候允许同步**（1 分钟窗口、失败退避、
 * 自动同步总开关、聚合走本地重算）在 `sync-gate.ts` 里，不要在这里加策略。
 *
 * 行为概要：
 * 1. 非订阅 / 无 `sourceUrl` → `skipped`（reason `notSubscribed`）；
 * 2. `melodock://feed/...` → 走 `deps.loadFeed(..., { bypassCache: true })`；
 * 3. `melodock://toplist/...` → 走 `deps.fetchToplistSongs({ platform, id })`；
 * 4. `melodock://sheet/...` → 走 `deps.fetchSheetDetail({ platform, id })`（波点等直取平台）；
 * 5. 其余 → `deps.parseSheet(sourceUrl)`，`kind !== "sheet"` 落 `parseFailed`；
 * 6. 内容写入统一走 `upsertSubscribedSheet`（`allowEmpty` 恒 false）；
 * 7. 任何 throw → `classifySyncError` 分类后写失败态。
 *
 * **永不 reject**：调度器与 UI 都不需要 try/catch（失败信息在返回值与歌单状态里）。
 *
 * @param sheet 待同步的歌单（最小字段集见 `ISubscribedSyncSheetLike`）
 * @param deps 运行时依赖
 * @returns 结构化结果
 *
 * @example
 * const outcome = await syncSubscribedSheet(sheet, deps);
 * if (outcome.kind === "ok" && outcome.changed) {
 *     // 内容真的变了 → 触发引用它的聚合订阅重算
 * }
 */
export async function syncSubscribedSheet(
    sheet: ISubscribedSyncSheetLike,
    deps: ISubscribedSyncDeps,
): Promise<ISheetSyncOutcome> {
    const now = deps.now ?? Date.now;
    const sheetId = sheet?.id ?? "";

    if (!sheet || sheet.type !== "subscribed") {
        return { kind: "skipped", sheetId, reason: "notSubscribed" };
    }
    const sourceUrl = typeof sheet.sourceUrl === "string" ? sheet.sourceUrl.trim() : "";
    if (!sourceUrl) {
        // 没有源链接 = 不是可同步的订阅（历史脏数据 / 导入时未写 sourceUrl）
        return { kind: "skipped", sheetId, reason: "notSubscribed" };
    }

    /**
     * —— 减少保护阈值：本次同步只读一次，所有写入分支共用 ——
     *
     * 缺省（单测 / 旧调用方）为 `undefined`，写入层不会做任何额外判断。
     */
    const shrinkGuard = resolveShrinkGuard(deps);

    /**
     * —— feed 订阅分支：栏目不是平台歌单，不能走 `parseSheet` ——
     *
     * ⚠️ 仅用于兼容历史数据。
     * 每日推荐 / 热歌 / 新歌属于周期性内容，按产品裁决（2026-11-08）
     * 不再提供订阅入口（只能收藏为快照），所以不会再有新的 `melodock://feed` 订阅产生。
     * 这里保留解析与同步能力，是为了不让已存在的旧订阅每分钟报 `parseFailed`。
     */
    if (sourceUrl.toLowerCase().startsWith(FEED_SOURCE_PREFIX)) {
        const feedSource = parseFeedSourceUrl(sourceUrl);
        if (!feedSource) {
            return recordFailure(
                deps,
                sheetId,
                "parseFailed",
                FAILURE_MESSAGE.parseFailed,
                "failed",
            );
        }
        if (!deps.loadFeed) {
            return recordFailure(
                deps,
                sheetId,
                "unknown",
                FAILURE_MESSAGE.unknown,
                "failed",
            );
        }

        try {
            const result = await deps.loadFeed(feedSource.kind, feedSource.size, {
                platforms: [...feedSource.platforms],
                // 关键：不绕过 10 分钟缓存，这次同步等于没做（拿到的是旧推荐）
                bypassCache: true,
            });
            const songs = toMusicItems(result?.songs);
            const syncedAt = now();
            const upsert = await deps.upsertSubscribedSheet({
                sourceUrl,
                sourcePlatform: sheet.sourcePlatform,
                sourceListId: sheet.sourceListId,
                title:
                    typeof sheet.title === "string" && sheet.title.trim()
                        ? sheet.title
                        : "订阅歌单",
                songCount: songs.length,
                musicList: songs,
                // 解析层返回空数组是常态，绝不能因此清空用户已有歌单
                allowEmpty: false,
                shrinkGuard,
                syncedAt,
            });
            return mapUpsertResult(deps, upsert, sheetId);
        } catch (error) {
            const classified = classifySyncError(error);
            return recordFailure(deps, sheetId, classified.kind, classified.message, mapOutcomeKind(classified.kind));
        }
    }

    /**
     * —— 榜单订阅分支：`melodock://toplist/<platform>/<id>`，同样不能走 `parseSheet` ——
     *
     * ⚠️ 仅用于兼容历史数据。
     * 排行榜是周期性内容，按产品裁决（2026-11-08）不再提供订阅入口
     * （只能收藏为快照），所以不会再有新的 `melodock://toplist` 订阅产生。
     * 这里保留解析与同步能力，是为了不让已存在的旧订阅每分钟报 `parseFailed`。
     */
    if (sourceUrl.toLowerCase().startsWith(TOPLIST_SOURCE_PREFIX)) {
        const toplistSource = parseToplistSourceUrl(sourceUrl);
        if (!toplistSource) {
            return recordFailure(
                deps,
                sheetId,
                "parseFailed",
                FAILURE_MESSAGE.parseFailed,
                "failed",
            );
        }
        if (!deps.fetchToplistSongs) {
            // 接线漏了（`sync/index.ts` 没传依赖）必须显式可见，不能静默跳过
            return recordFailure(
                deps,
                sheetId,
                "unknown",
                FAILURE_MESSAGE.toplistNotConfigured,
                "failed",
            );
        }

        try {
            const fetched = await deps.fetchToplistSongs({
                platform: toplistSource.platform,
                id: toplistSource.id,
            });
            // 与其它分支同口径：先过滤脏数据，空结果交给 `allowEmpty: false` 保护
            const songs = toMusicItems(fetched);
            const syncedAt = now();
            const upsert = await deps.upsertSubscribedSheet({
                sourceUrl,
                sourcePlatform: sheet.sourcePlatform,
                sourceListId: sheet.sourceListId,
                title:
                    typeof sheet.title === "string" && sheet.title.trim()
                        ? sheet.title
                        : "订阅歌单",
                songCount: songs.length,
                musicList: songs,
                // 榜单接口偶发返回空（风控 / 接口变动），绝不能因此清空用户歌单
                allowEmpty: false,
                shrinkGuard,
                syncedAt,
            });
            return mapUpsertResult(deps, upsert, sheetId);
        } catch (error) {
            const classified = classifySyncError(error);
            return recordFailure(deps, sheetId, classified.kind, classified.message, mapOutcomeKind(classified.kind));
        }
    }

    // —— 直取平台订阅分支：`melodock://sheet/<platform>/<id>`（波点） ——
    if (sourceUrl.toLowerCase().startsWith(DIRECT_SHEET_SOURCE_PREFIX)) {
        const direct = parseDirectSheetSourceUrl(sourceUrl);
        if (!direct) {
            return recordFailure(
                deps,
                sheetId,
                "parseFailed",
                FAILURE_MESSAGE.parseFailed,
                "failed",
            );
        }
        if (!deps.fetchSheetDetail) {
            // 接线漏了（`sync/index.ts` 没传依赖）必须显式可见，不能静默跳过
            return recordFailure(
                deps,
                sheetId,
                "unknown",
                FAILURE_MESSAGE.directSourceNotConfigured,
                "failed",
            );
        }

        try {
            const remote = await deps.fetchSheetDetail({
                platform: direct.platform,
                id: direct.id,
            });
            // 与其它分支同口径：先过滤脏数据，空结果交给 `allowEmpty: false` 保护
            const songs = toMusicItems(remote?.songs);
            const syncedAt = now();
            const upsert = await deps.upsertSubscribedSheet({
                sourceUrl,
                // 以库里存的来源为准（去重键不能变）；老数据缺字段时回落到地址里的平台 / id
                sourcePlatform: sheet.sourcePlatform ?? remote?.platform ?? direct.platform,
                sourceListId: sheet.sourceListId ?? remote?.id ?? direct.id,
                title:
                    typeof remote?.title === "string" && remote.title.trim()
                        ? remote.title
                        : typeof sheet.title === "string" && sheet.title.trim()
                            ? sheet.title
                            : "订阅歌单",
                cover: remote?.artwork,
                description: remote?.description,
                /**
                 * 有曲目时才写条数：直取失败时 `getSheetDetail` 会给 `songCount: 0`，
                 * 直接透传会把 `worksNum` 抹成 0（内容其实被 `allowEmpty: false` 保住了，
                 * 只有「几首歌」的角标变 0，看起来像歌单空了）。空结果传 `undefined`，
                 * `upsertSubscribedSheet` 会保留原值。
                 */
                songCount:
                    songs.length > 0
                        ? typeof remote?.songCount === "number"
                            ? remote.songCount
                            : songs.length
                        : undefined,
                musicList: songs,
                // 直取失败 / 平台返回空是常态，绝不能因此清空用户已有歌单
                allowEmpty: false,
                shrinkGuard,
                syncedAt,
            });
            return mapUpsertResult(deps, upsert, sheetId);
        } catch (error) {
            const classified = classifySyncError(error);
            return recordFailure(
                deps,
                sheetId,
                classified.kind,
                classified.message,
                mapOutcomeKind(classified.kind),
            );
        }
    }

    // —— 常规分支：wy / tx / kg / kw 的平台歌单链接 ——
    let parsed: IParsedSheetLike | undefined;
    try {
        parsed = (await deps.parseSheet(sourceUrl)) as IParsedSheetLike | undefined;
    } catch (error) {
        const classified = classifySyncError(error);
        return recordFailure(deps, sheetId, classified.kind, classified.message, mapOutcomeKind(classified.kind));
    }

    if (!parsed || parsed.kind !== "sheet" || !parsed.sheet) {
        return recordFailure(
            deps,
            sheetId,
            "parseFailed",
            parsed?.kind === "song" ? FAILURE_MESSAGE.parseFailedSong : FAILURE_MESSAGE.parseFailed,
            "failed",
        );
    }

    const remote = parsed.sheet;

    /**
     * **平台一致性守卫**（历史脏行的止损）
     *
     * 订阅时如果拼错了平台（比如把 QQ 的歌单链接标成了网易云订阅），这条订阅会每分钟
     * 把「另一个平台的曲目」写进这条歌单 —— 用户看到的就是「我的网易云歌单里全是 QQ 的歌」，
     * 而且每分钟都在变。UI 侧已经在订阅入口拦住新数据，但**库里已经存下的脏行**
     * 还会继续同步并覆盖内容，所以同步时必须再守一道。
     *
     * 判定：
     * - 两边**都非空且不等** → 视为订阅已损坏：不写内容、只落失败态，等用户重新订阅；
     * - 任一侧为空（老数据没写 `sourcePlatform`，或解析器没给 `platform`）→ 放行，
     *   否则会把一批本来能用的订阅直接停摆。
     */
    const declaredPlatform =
        typeof sheet.sourcePlatform === "string" ? sheet.sourcePlatform.trim() : "";
    const parsedPlatform = typeof remote.platform === "string" ? remote.platform.trim() : "";
    if (declaredPlatform && parsedPlatform && declaredPlatform !== parsedPlatform) {
        return recordFailure(
            deps,
            sheetId,
            "parseFailed",
            `同步失败：源地址解析到了「${platformLabel(parsedPlatform)}」平台，` +
                `与订阅的「${platformLabel(declaredPlatform)}」平台不符，` +
                "已保留原内容（请取消订阅后重新订阅）",
            "failed",
        );
    }

    const sourcePlatform = (sheet.sourcePlatform ?? remote.platform) as OnlinePlatform | undefined;
    const sourceListId = sheet.sourceListId ?? remote.id;
    if (!sourcePlatform || !sourceListId) {
        // 上线路径不会有这种数据（导入时就写了 sourcePlatform / sourceListId），
        // 但缺了它 `upsertSubscribedSheet` 会每次新建一条歌单，必须拦住。
        return recordFailure(
            deps,
            sheetId,
            "parseFailed",
            FAILURE_MESSAGE.parseFailed,
            "failed",
        );
    }

    const songs = toMusicItems(remote.songs);
    try {
        const upsert = await deps.upsertSubscribedSheet({
            sourceUrl,
            sourcePlatform,
            sourceListId,
            title: typeof remote.title === "string" && remote.title.trim() ? remote.title : sheet.title,
            cover: remote.artwork,
            description: remote.description,
            songCount: typeof remote.songCount === "number" ? remote.songCount : songs.length,
            musicList: songs,
            allowEmpty: false,
            shrinkGuard,
            syncedAt: now(),
        });
        return mapUpsertResult(deps, upsert, sheetId);
    } catch (error) {
        const classified = classifySyncError(error);
        return recordFailure(deps, sheetId, classified.kind, classified.message, mapOutcomeKind(classified.kind));
    }
}

/**
 * 失败类型 → 结果分类（`authFailed` / `rateLimited` 要被调度器识别出来做退避）。
 *
 * @param errorKind 失败类型
 */
function mapOutcomeKind(errorKind: SheetSyncErrorKind): SheetSyncOutcomeKind {
    if (errorKind === "authFailed") {
        return "authFailed";
    }
    if (errorKind === "rateLimited") {
        return "rateLimited";
    }
    return "failed";
}
