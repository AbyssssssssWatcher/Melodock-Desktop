/**
 * @file renderer/core/home-feed/platforms.ts
 * @description
 * 首页 feed 的**平台选择**规则（纯逻辑，零渲染、零网络）。
 *
 * ## 为什么要单独一层「平台选择」
 * 首页四张卡（每日推荐 / 热歌速递 / 新歌推荐）取什么歌，取决于**用户导入过哪些平台的歌单**：
 * - 完全没导入过订阅歌单 → 全家桶（网易云 + QQ + 酷狗）综合取，保证首屏一定有内容；
 * - 导入过 wy / tx 的订阅歌单 → 只按导入过的平台取，避免「我不用酷狗却满屏酷狗」；
 * - 只导入过酷我 / 汽水（这两家没有 `getFeed` 能力）→ 回落网易云，
 *   否则首页会出现三张空卡片，用户会以为软件坏了。
 *
 * ## ⚠️ `kw` 故意不在 `FEED_PLATFORMS` 里
 * `PlatformAdapter.getFeed` 只有 `wy` / `tx` / `kg` 三家实现了，
 * `kw` 调用会返回空数组。放进来只会白白多打一次请求，还要在去重时被过滤掉。
 *
 * ## ⚠️ 为什么 `getAllSheets` 用惰性 `require`
 * `music-sheet/frontend` 会连带拉起 Dexie 与 `window`（见 `shared/i18n/renderer.ts`），
 * 而 `resolvePreferredFeedPlatforms` 是**纯函数**，要被 node:test 单测直接 import。
 * 顶层静态 import 会让「只想测纯函数」的测试进程直接炸在 `window is not defined` 上。
 * 所以把 store 的读取推迟到真正调用 `getPreferredFeedPlatforms()` 时。
 */

/**
 * 有首页 feed 能力的平台，**按优先级排列**（`kw` 无 `getFeed`，不要放进来）。
 *
 * 优先级决定了两件事：
 * 1. 兜底时优先补谁（`wy` 三类都有，最稳）；
 * 2. 副标题「来自 网易云 · QQ音乐」的排列顺序。
 */
export const FEED_PLATFORMS = ["wy", "tx", "kg"] as const;

/** 有 feed 能力的平台 key */
export type FeedPlatform = (typeof FEED_PLATFORMS)[number];

/**
 * 平台中文名（渲染进程用，**别从主进程 `errors.ts` import**）。
 *
 * 主进程那份是给日志/错误文案用的；渲染进程跨进程 import 主进程模块会把 axios 打进包。
 */
export const FEED_PLATFORM_LABEL: Record<FeedPlatform, string> = {
    wy: "网易云",
    tx: "QQ音乐",
    kg: "酷狗",
};

/** 兜底平台：三类 feed 都有数据，任何兜底都从它开始 */
export const FEED_FALLBACK_PLATFORM: FeedPlatform = "wy";

/**
 * 订阅歌单里「平台」这一维只需要这两个字段（结构化类型，不绑死 `IDBMusicSheetItem`）。
 */
export interface ISubscribedSheetLike {
    /** 歌单类型：只有 `subscribed` 代表「从某个平台导入」 */
    type?: string;
    /** 订阅源平台 */
    sourcePlatform?: string;
    /** 订阅源的远程歌单 id（`type === "subscribed"` 时有效） */
    sourceListId?: string;
    /**
     * 订阅源链接原文（`type === "subscribed"` 时有效）。
     *
     * 这里只需要它来识别**伪协议订阅**（`melodock://`）——见
     * `PSEUDO_SOURCE_PREFIX` 的说明，判定「导入过哪些平台」时必须把它们排除。
     */
    sourceUrl?: string;
}

/**
 * 伪协议订阅源的统一前缀。
 *
 * 首页每日推荐 / 热歌 / 新歌、排行榜这类**不是**某个平台真实歌单的内容，
 * 曾经也能被「订阅」（伪协议源，现已停止该能力，仅兼容历史数据），`sourceUrl` 走 `melodock://`。
 *
 * ⚠️ 这类歌单的 `sourcePlatform` 是**占位值**（目前填 `"wy"`，只为了满足
 * `upsertSubscribedSheet` 的去重键类型）。如果把它们当成「用户导入过网易云」，
 * 会造成一个很隐蔽的死循环：
 * 1. 新用户没导入过任何歌单 → 首页按全家桶 `wy/tx/kg` 取；
 * 2. 他订阅了「每日推荐」→ 库里多一条 `sourcePlatform: "wy"` 的订阅歌单；
 * 3. 下次算平台时只看到 `wy` → 首页缩成只剩网易云；
 * 4. `sourceListId` 里带平台列表，于是「已订阅」判定失效，再点一次又多一条。
 * 所以这里必须按 `sourceUrl` 前缀把它们从「导入过哪些平台」的推断里剔掉。
 */
export const PSEUDO_SOURCE_PREFIX = "melodock://";

/**
 * 判断一条订阅是不是伪协议订阅（feed / 排行榜等自造内容，非平台真实歌单）。
 *
 * ⚠️ `melodock://sheet/...`（波点直取源）也会命中这里，**这是有意的**：
 * 波点不是 feed 平台，把它当成「用户导入过某家 feed 平台」会让
 * `resolvePreferredFeedPlatforms` 缩成只剩 `wy`（见 `PSEUDO_SOURCE_PREFIX` 的死循环说明）。
 * 直取源的 `sourcePlatform` 是**真平台**（波点），但「能否取 feed」与它无关，
 * 所以仍然不参与 feed 平台推断。同步侧另有 `isLegacyPseudoSourceUrl` 区分
 * 「历史停用」与「在用直取」，两者不要合并。
 *
 * @param sheet 订阅歌单（结构化最小字段）
 */
export function isPseudoSourceSheet(sheet?: ISubscribedSheetLike | null): boolean {
    const url = sheet?.sourceUrl;
    // 先 trim：历史脏数据 / 手工导入可能带前导空格，不 trim 会漏判成「真实订阅」
    // 进而用它的占位 sourcePlatform 污染平台推断（实测会把首页缩成只剩网易云）
    return typeof url === "string" && url.trim().startsWith(PSEUDO_SOURCE_PREFIX);
}


/**
 * 判断一个字符串是不是有 feed 能力的平台。
 *
 * @param platform 平台 key（可能来自歌单的 `sourcePlatform`，也可能是任意脏数据）
 */
export function isFeedPlatform(platform?: string): platform is FeedPlatform {
    if (typeof platform !== "string") {
        return false;
    }
    return (FEED_PLATFORMS as readonly string[]).includes(platform);
}

/**
 * **纯函数**：根据歌单列表算出首页该用哪些平台。
 *
 * 判定口径：
 * - 只认 `type === "subscribed"` 且带 `sourcePlatform` 的歌单（`local` 快照不算导入过平台）；
 * - **伪协议订阅（`melodock://`）一律跳过**，理由见 `PSEUDO_SOURCE_PREFIX`；
 * - 一条订阅都没有 → `[...FEED_PLATFORMS]`（全家桶）；
 * - 有订阅但和 `FEED_PLATFORMS` 无交集（只导入过酷我 / 汽水）→ `["wy"]`；
 * - 有交集 → 交集内按 `FEED_PLATFORMS` 的优先级顺序输出（同输入必得同输出）。
 *
 * @param sheets 全量歌单（`getAllSheets()` 的返回值）
 * @returns 平台列表，**至少一项**
 *
 * @example
 * // 没导入过任何订阅歌单
 * resolvePreferredFeedPlatforms([{ type: "local" }]) // ["wy", "tx", "kg"]
 *
 * @example
 * // 只导入过酷我（无 feed 能力）→ 回落网易云
 * resolvePreferredFeedPlatforms([{ type: "subscribed", sourcePlatform: "kw" }]) // ["wy"]
 *
 * @example
 * // 只订阅了「每日推荐」（伪协议）→ 仍然视作没导入过，全家桶
 * resolvePreferredFeedPlatforms([
 *     { type: "subscribed", sourcePlatform: "wy", sourceUrl: "melodock://feed/daily/wy,tx/30" },
 * ]) // ["wy", "tx", "kg"]
 */
export function resolvePreferredFeedPlatforms(
    sheets?: readonly ISubscribedSheetLike[] | null,
): FeedPlatform[] {
    /** 是否见过「有效的订阅歌单」——用来区分「没导入过」和「导入过但没有 feed 平台」 */
    let sawSubscribed = false;
    const imported = new Set<FeedPlatform>();

    for (const sheet of sheets ?? []) {
        if (!sheet || sheet.type !== "subscribed") {
            continue;
        }
        // 伪协议订阅的 sourcePlatform 是占位值，不能拿来推断用户在用哪些平台
        if (isPseudoSourceSheet(sheet)) {
            continue;
        }
        const platform = sheet.sourcePlatform;
        if (typeof platform !== "string" || !platform) {
            continue;
        }
        sawSubscribed = true;
        if (isFeedPlatform(platform)) {
            imported.add(platform);
        }
    }

    if (!sawSubscribed) {
        return [...FEED_PLATFORMS];
    }
    if (imported.size === 0) {
        // 导入过酷我 / 汽水这类没有 feed 能力的平台：给一张保底牌，别让首页整片空白
        return [FEED_FALLBACK_PLATFORM];
    }
    // Set 的插入顺序取决于歌单顺序，这里改按优先级输出，保证跨设备 / 跨次启动结果一致
    return FEED_PLATFORMS.filter((platform) => imported.has(platform));
}

/** `music-sheet/frontend` 的模块类型（只用于惰性 require 的类型标注） */
type SheetsFrontendModule = typeof import("@renderer/core/music-sheet/frontend/index.old");

/**
 * 读当前内存里的全量歌单。
 *
 * 惰性 `require` 而不是顶层 import：见文件头的说明。
 *
 * @returns 全量歌单；拿不到时返回空数组
 */
function readAllSheets(): IMusic.IDBMusicSheetItem[] {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const module = require("@renderer/core/music-sheet/frontend/index.old") as SheetsFrontendModule;
    return module.getAllSheets?.() ?? [];
}

/**
 * 首页 feed 该用哪些平台（读真实 store 的版本）。
 *
 * 读 store 失败（未初始化 / 预加载缺失）时按「没导入过」处理，返回全家桶 ——
 * 首页宁可多取几家，也不能因为一次读失败变成三个空卡片。
 *
 * @returns 平台列表，**至少一项**
 */
export function getPreferredFeedPlatforms(): FeedPlatform[] {
    try {
        return resolvePreferredFeedPlatforms(readAllSheets());
    } catch (error) {
        console.warn("[home-feed] 读取歌单列表失败，按未导入处理", error);
        return [...FEED_PLATFORMS];
    }
}
