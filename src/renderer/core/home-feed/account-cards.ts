/**
 * @file renderer/core/home-feed/account-cards.ts
 * @description
 * 首页「账号卡片区」的数据层（猜你喜欢 / 收藏歌单 / 私藏专辑 / 电台）。
 *
 * ## 五分类映射（2026-11-18 拍板）
 *
 * | 区块 | 数据源 | 说明 |
 * | --- | --- | --- |
 * | 猜你喜欢 | `accountFeed(featured)` | 平台推送：wy/tx 是推荐歌单，kg 是歌曲流，按 `itemType` 自适应渲染 |
 * | 收藏歌单 | `accountFeed(liked)` + `accountFeed(playlists)` | 平台「我喜欢」+ 创建/收藏歌单，合并去重 |
 * | 私藏专辑 | `accountAlbums` | 跨平台账号专辑（wy / tx / kg），不再只走 qq-api |
 * | 电台（原私人FM） | `accountFeed(radio)` | 跨平台电台 / 私人 FM / 榜单流 |
 *
 * 顶部「每日推荐」卡走 `loadDailyAll`，**不在这里、也不要改**。
 *
 * ## 四种状态
 *
 * | `status` | 含义 | UI |
 * | --- | --- | --- |
 * | `loading` | 首次请求还没回来 / 切换平台中 | 骨架屏 |
 * | `ready` | 有数据 | 卡片 |
 * | `needLogin` | 聚合器明确说没登录，**且该平台确实不在已登录列表** | 「登录音乐平台账号后显示」占位 |
 * | `error` | 真失败（读取失败 / 上游抖动），与「未登录」严格区分 | 「读取失败，请重试」+ 重试按钮 |
 * | `hidden` | 平台没这个模块 / 空列表 / 桥未注入 | **整区不渲染**（静默） |
 *
 * ## 未登录 ≠ 读取失败（2026-12 真机 bug 修复）
 *
 * 真机现象：5 平台全登录，切到汽水时**先闪一下收藏歌单、不到 1 秒变成「登录后显示」**。
 * 根因是汽水的 `liked` / `playlists` 共用同一条 `user_playlists` 上游，该请求若**短暂**
 * 返回 `auth-required`（桥会话未就绪 / 风控抖动），两个分类会同时回 `needLogin`，
 * 合并后就被误渲染成登录引导 —— 但用户明明是已登录状态（平台选择器里都能选中汽水）。
 *
 * 修复分三层：
 * 1. **已知已登录的平台绝不再显示登录引导**：{@link demoteNeedLoginToError} 把
 *    「平台确实在已登录列表里」时的 `needLogin` 降级成 `error`（真失败）；
 * 2. **保住上一份好数据**：{@link preferLastGoodSection} 让一次失败/误判不击穿已经
 *    展示过的内容（数据不闪退，也不会从「有卡片」变成「读取失败」）；
 * 3. **切换平台先置 loading**：{@link useAccountCards} 的 `setPlatform` 立刻清空旧平台
 *    状态并递增请求代际号，避免「旧平台数据 / 旧响应」被误当成本平台内容展示。
 *
 * ## 平台筛选（2026-11 用户需求）
 *
 * 首页「猜你喜欢」上方有一排平台筛选器（{@link useAccountCards} 的 `platform`）：
 * - `wy` / `tx` / `kg` → 四区请求都带 `platform`，只显示那一家；
 * - `all` → 四区请求**不带** `platform`，下游按「已登录平台轮转合并」返回。
 *   ⚠️ UI 上**已经没有「全部」这一项**（2026-11-18 用户要求照 LiziAir 重做），
 *   所以 `all` 只作为「还没问到登录态 / 一家都没登录」的中间态存在；
 *   真正取数前都会由 {@link resolveAccountCardPlatform} 落到第一个已登录平台。
 *
 * 筛选值持久化在 localStorage（`melodock.home.accountPlatform`），下次启动沿用。
 * 切换筛选**不清缓存**：缓存 key 里带了平台维度，切回来还能命中上一份数据。
 *
 * ## 刷新冷却
 *
 * 「刷新」（原「换一批」）走 {@link IAccountCardsController.reload}：**60 秒**内重复点击
 * 直接 return、一个请求都不发 —— 三个平台的账号接口都有风控，连点会把账号打进小黑屋。
 *
 * 放行判断**以主进程为准**（`@main/folia/refresh`.manual()）：MD 首页与 F 各存一份
 * 60 秒计时时，先点 MD 再点 F 会一分钟打两轮请求，只有主进程同时看得见两边。
 * 本地 `lastRefreshAt` 退化成两件事：**UI 倒计时** + 桥不存在时的**兜底判定**。
 *
 * ## 缓存
 *
 * 模块级缓存 **5 分钟**（`CACHE_TTL_MS`）。key 带**两个维度**：
 * 1. 已登录平台列表 —— 同一台机器上「只登录 QQ」和「三家都登录」拿到的内容不同；
 * 2. 当前筛选平台 —— `all` 的轮转合并结果与单平台结果不能互相顶替。
 *
 * - 只缓存 `ready`；`needLogin` **仅在确认未登录时**缓存 30 秒（挡 StrictMode 双挂载的第二次请求），
 *   已登录平台的 `needLogin`（上游 `auth-required` 抖动）不写负缓存；登录状态变化由
 *   `onAccountsChanged` 直接清缓存；
 * - `hidden` 不缓存：网络抖一下就锁住整区，比重新请求更糟；
 * - 同一 key 的并发请求合并成一条（`inflight`）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import PlatformAuth from "@shared/platform-auth/renderer";
import type {
    IAccountFeedPage,
    IRemoteAlbumBrief,
    IRemoteSheetBrief,
    IRemoteSong,
} from "@shared/platform-adapter/main/types";
import {
    loadAccountAlbums,
    loadAccountFeed,
    type IAccountAlbumRequest,
    type IAccountFeedItem,
    type IAccountFeedRequest,
} from "@renderer/core/account-feed";
import {
    modulesForPlatform,
    type HomeOnlineModuleKey,
} from "./platform-modules";
import { getDayIndex } from "./day-seed";

/** 每区最多展示的条数（用户裁决：10） */
export const ACCOUNT_CARD_LIMIT = 10;

/** 成功数据的缓存时长 */
const CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * 手动刷新的冷却时长（用户裁决：60 秒）。
 *
 * 三个平台的账号接口都有风控：连续「换一批」会把账号打进限流甚至临时封禁，
 * 所以冷却不只是 UI 层面的防抖，**不发请求**才是目的。
 */
export const ACCOUNT_REFRESH_COOLDOWN_MS = 60 * 1000;

/**
 * 筛选器里可用的账号平台（顺序固定：wy → tx → kg → qishui → bodian，与聚合器一致）。
 *
 * ⚠️ 只用于**首页四区 / 收藏专辑页**的平台筛选。排行榜（`toplist-view`）、
 * 歌单漫游（`recommend-sheets-view`）、搜索结果筛选（`search-platform.ts`）、
 * F 页搜索（`provider-search.ts` 的 `FOLIA_SEARCH_PLATFORMS`）都是**各自独立**的清单，
 * 汽水 / 波点**不许**加进去（产品裁决：两家都不补榜单 / 漫游 / 搜索筛选）。
 */
export const ACCOUNT_CARD_PLATFORMS = ["wy", "tx", "kg", "qishui", "bodian"] as const;

/** 首页账号卡片区的筛选平台；`all` = 不传平台，下游轮转合并全部已登录平台 */
export type AccountCardPlatform = "all" | (typeof ACCOUNT_CARD_PLATFORMS)[number];

/**
 * 平台筛选的持久化 key。
 *
 * 首页与「收藏专辑」页**各存一份**：用户在专辑页切到酷狗，不该顺手把首页的
 * 四区筛选也改掉 —— 这是两个独立视图，各有各的上下文。
 */
export const ACCOUNT_PLATFORM_STORAGE_KEYS = {
    /** 首页四区（猜你喜欢 / 收藏歌单 / 私藏专辑 / 电台） */
    home: "melodock.home.accountPlatform",
    /** 收藏专辑页（`/main/account-albums`） */
    albums: "melodock.home.accountAlbumsPlatform",
} as const;

/** 首页四区实际使用的 key */
const PLATFORM_STORAGE_KEY = ACCOUNT_PLATFORM_STORAGE_KEYS.home;

/**
 * 未登录状态的短缓存。
 *
 * 只用来挡住 React StrictMode 的「挂载 → 卸载 → 再挂载」造成的第二次请求；
 * 真正的登录状态变化由 `onAccountsChanged` 清缓存，不靠这个 TTL。
 */
const NEED_LOGIN_TTL_MS = 30 * 1000;

/** 四个区块的 key */
export type AccountCardKind =
    | "guessYouLike"
    | "userPlaylists"
    | "userAlbums"
    | "personalFm";

/** 一个区块的状态 */
export interface IAccountCardSection<T> {
    status: "loading" | "ready" | "needLogin" | "error" | "hidden";
    items: T[];
}

/** 区块状态枚举（UI 只关心状态时用它，不用再写泛型） */
export type AccountCardStatus = IAccountCardSection<unknown>["status"];

/**
 * 把「假未登录」降级成「真失败」（纯函数，单测用）。
 *
 * 已登录平台的 `needLogin` 一定不是真的「需要登录」：平台选择器只渲染**已登录**平台，
 * 用户能选中汽水就证明它登录着。这种 `needLogin` 实际来自上游的短暂 `auth-required`
 * （汽水 `liked` / `playlists` 共用 `user_playlists`，会话抖动时两家同时回未登录），
 * 属于**读取失败**，应显示「读取失败，请重试」而不是导流去登录。
 *
 * @param section 聚合器产出的区块状态
 * @param hasLoggedInPlatform 当前请求范围内是否存在已登录平台（`true` = 用户已登录）
 * @returns 降级后的区块状态（不修改原对象）
 */
export function demoteNeedLoginToError<T>(
    section: IAccountCardSection<T>,
    hasLoggedInPlatform: boolean,
): IAccountCardSection<T> {
    if (hasLoggedInPlatform && section.status === "needLogin") {
        return { status: "error", items: [] };
    }
    return section;
}

/**
 * 一次失败不要击穿已经展示过的内容（纯函数，单测用）。
 *
 * 场景：先成功拿到一屏歌单（`ready`），随后一次刷新 / 平台切换的请求因上游抖动失败
 * （`needLogin` / `error` / `hidden`）。此时**保住上一份好数据**比换成错误态更符合预期，
 * 用户不会看到「卡片闪一下没了 / 变成登录提示」。
 *
 * 只在上一份数据**确实有内容**时才保底；空列表按最新结果走（真的空了就该空）。
 *
 * @param fresh 本次取数结果
 * @param lastGood 上一次缓存里可用的数据（可能不存在 / 已过期）
 * @returns 应当对外展示的区块状态
 */
export function preferLastGoodSection<T>(
    fresh: IAccountCardSection<T>,
    lastGood: { items?: unknown[] } | null | undefined,
): IAccountCardSection<T> {
    if (fresh.status === "ready") {
        return fresh;
    }
    const items = lastGood && Array.isArray(lastGood.items) ? lastGood.items : [];
    if (fresh.status !== "loading" && items.length > 0) {
        return { status: "ready", items: items as T[] };
    }
    return fresh;
}

/**
 * 主动登录态校验的最小间隔（毫秒）。
 *
 * 为什么要节流：`PlatformAuth.checkLogin` 即使判定「有效」，主进程也会走
 * `markLoggedIn` 并广播 `accountsChanged`，而首页订阅收到广播会**清缓存重取四区**。
 * 不节流的话，连续切平台会额外多打一轮四区取数请求。
 *
 * 说明：`accountsChanged` 回调本身**不再触发**校验（只有首次加载 / 切平台 / 手动刷新
 * 三处会调），所以不存在「校验 → 广播 → 取数 → 校验」的无限自激；节流纯粹是
 * 为了减少重复请求。30 秒足够挡住连点，也不影响这三个触发点的检测能力。
 */
export const ACCOUNT_LOGIN_CHECK_MIN_INTERVAL_MS = 30 * 1000;

/** 每个平台最近一次主动校验的时间戳（模块级：切页 / 重挂载也不会连点） */
const lastAccountLoginCheckAt = new Map<string, number>();

/** 正在校验的平台（防止同一平台并发重复请求） */
const accountLoginCheckInFlight = new Set<string>();

/**
 * 判断现在是否值得对某个平台发起主动登录态校验。
 *
 * 只做「该不该发」的判定，不碰网络：已在校验中 / 距上次不足 `minIntervalMs`
 * / 非具体平台（`all` / 空串）都返回 `false`。
 *
 * `force = true` 时**绕过节流**（等价于把 `minIntervalMs` 当 0），但**在途去重保留**：
 * 用户主动点「重试 / 重新登录」、或已登录平台却被上游误报 `needLogin` 需要立刻回流时，
 * 不能被「刚校验过 30 秒」挡住；同一平台的并发校验仍然只发一次。
 *
 * @param platform 平台 key
 * @param now 当前时间（注入便于单测）
 * @param minIntervalMs 最小间隔
 * @param force 是否强制（绕过节流，保留在途去重）
 * @returns 是否应该校验
 */
export function shouldCheckAccountLogin(
    platform: string,
    now: number = Date.now(),
    minIntervalMs: number = ACCOUNT_LOGIN_CHECK_MIN_INTERVAL_MS,
    force: boolean = false,
): boolean {
    if (!platform || platform === "all") {
        return false;
    }
    if (accountLoginCheckInFlight.has(platform)) {
        return false;
    }
    const interval = force ? 0 : minIntervalMs;
    return now - (lastAccountLoginCheckAt.get(platform) ?? 0) >= interval;
}

/**
 * 对「目标平台」发起一次 **fire-and-forget** 的服务端登录态校验。
 *
 * 目的：汽水这类平台的会话可能在手机端退出 / 被风控后失效，只靠本地
 * `expiresAt` 永远发现不了；进首页四区 / 切平台 / 刷新时顺手问一次服务端
 * （`user_playlists{limit:1}` 的轻量校验，见 `qishui.ts` 的 `checkLogin`）。
 *
 * ## 不阻塞、不误判
 *
 * - **不 await**：首屏取数不等待校验结果，网络慢也只是晚一点收到
 *   `accountsChanged`；
 * - **不改状态**：结论由主进程处理（只有明确 `expired` 才 `markExpired` 并广播，
 *   `unknown` 保持原状态），渲染层只负责触发；
 * - **失败静默**：桥缺失 / IPC 失败只留一条 `console.warn`，不影响卡片展示；
 * - 既有降级（{@link demoteNeedLoginToError} / {@link preferLastGoodSection}）不变。
 *
 * @param target 当前筛选平台（`all` = 对全部已登录平台各校验一次）
 * @param loggedInPlatforms 当前已登录的平台列表（`syncPlatforms` 刚拿到的）
 * @param options `force: true` 绕过节流（用户主动重试 / 已登录却 needLogin 时用），
 *                但同一平台的并发校验仍只发一次
 */
export function verifyAccountPlatformLogin(
    target: AccountCardPlatform,
    loggedInPlatforms: readonly AccountCardPlatform[],
    options: { force?: boolean } = {},
): void {
    const force = options.force === true;
    const targets = target === "all" ? loggedInPlatforms : [target];
    for (const platform of targets) {
        if (!shouldCheckAccountLogin(platform, Date.now(), ACCOUNT_LOGIN_CHECK_MIN_INTERVAL_MS, force)) {
            continue;
        }
        accountLoginCheckInFlight.add(platform);
        lastAccountLoginCheckAt.set(platform, Date.now());
        void PlatformAuth.checkLogin(platform as OnlinePlatform)
            .catch((error: unknown) => {
                // 网络 / 桥异常：主进程按「保持原状态」处理，这里只留痕
                console.warn(`[home-feed] ${platform} 登录态主动校验失败（不改变登录态）`, error);
            })
            .finally(() => {
                accountLoginCheckInFlight.delete(platform);
            });
    }
}

/**
 * 强制回流校验的最小间隔（毫秒）。
 *
 * 为什么需要这个「回流闸」而不是直接靠 {@link shouldCheckAccountLogin} 的 30 秒节流：
 * 强制校验（`force:true`）会绕过那个节流，而校验成功时主进程会 `markLoggedIn` → 广播
 * `accountsChanged` → 首页清缓存重取四区（`run(true)`）。若该平台持续回 `auth-required`
 * （账号有效但接口抖动），每次重取都会再次满足「已登录 + needLogin」→ 再强制校验 →
 * 再广播 → 无限自激，把账号打进风控。这里用**独立于普通节流**的一道闸兜底：
 * 同一平台此路径最多 30 秒触发一次，保证「一次失败最多回流一次」，不会死循环。
 */
const NEED_LOGIN_REVERIFY_MIN_INTERVAL_MS = 30 * 1000;

/** 每个平台最近一次「已登录却 needLogin」强制回流的时间戳（模块级，跨重挂载共享） */
const lastNeedLoginReverifyAt = new Map<string, number>();

/**
 * 「已登录平台却返回 needLogin」时，本次取数是否应触发一次**强制**登录态回流。
 *
 * 纯判定，不碰网络 / 不改状态，便于单测。判定条件三缺一不可：
 * 1. 当前是**具体平台**（`all` 没有单一平台可校验）；
 * 2. 该平台**确实在已登录列表**里（否则「未登录」是真的，不该回流）；
 * 3. 四区里**至少有一个**区块是 `needLogin`（说明上游这次把已登录账号报成未登录）。
 *
 * @param sections 本次四区的原始状态（**降级前**，即尚未经 {@link demoteNeedLoginToError}）
 * @param platform 当前筛选平台
 * @param loggedInPlatforms 当前已登录平台
 * @returns 是否需要触发强制校验
 */
export function needsForcedLoginReverify(
    sections: readonly IAccountCardSection<unknown>[],
    platform: AccountCardPlatform,
    loggedInPlatforms: readonly string[],
): boolean {
    if (platform === "all") {
        return false;
    }
    if (!loggedInPlatforms.includes(platform)) {
        return false;
    }
    return sections.some((section) => section.status === "needLogin");
}

/**
 * 强制回流校验：写「强制回流时间戳」并触发一次 `force:true` 的登录态校验。
 *
 * ## 为什么抽成一个函数（谁和谁共用）
 * 两个入口都必须「一次用户点击最多发一次 checkLogin」：
 * 1. {@link loadAccountCards} 的「已登录却 needLogin」回流闸；
 * 2. {@link useAccountCards} 的 `retry()`（用户点「重试」时先验登录再重取）。
 *
 * 历史 bug：`retry()` 先自己 `verifyAccountPlatformLogin(force)` 一次，随后 `run()` 触发的
 * `loadAccountCards` 回流闸又看不到「刚校验过」的记录 → 同一次点击**发两次 checkLogin**。
 * 现在两边共用同一张 `lastNeedLoginReverifyAt` 时间戳 + 同一个校验调用，天然去重。
 *
 * @param platform 目标平台（`all` 时对全部已登录平台各校验一次，无单一平台可闸）
 * @param loggedInPlatforms 当前已登录平台
 * @param options `respectThrottle`：
 *   - `true`（回流闸路径，默认）：距上次不足 {@link NEED_LOGIN_REVERIFY_MIN_INTERVAL_MS}
 *     则跳过并返回 `false`，防止 `checkLogin → accountsChanged → 重取 → 再校验` 自激；
 *   - `false`（`retry()` 路径）：用户主动点重试，**总是校验一次**（保留「先验登录再重取」），
 *     但仍写时间戳，让同一次点击内的回流闸不再重复。
 * @returns 是否真的发起了校验
 */
export function forceReverifyLogin(
    platform: AccountCardPlatform,
    loggedInPlatforms: readonly AccountCardPlatform[],
    options: { respectThrottle?: boolean } = {},
): boolean {
    if (platform === "all") {
        // 没有单一平台可打「强制回流时间戳」，沿用 verify 自身 force 语义（对每个已登录平台各校验一次）
        verifyAccountPlatformLogin(platform, loggedInPlatforms, { force: true });
        return true;
    }
    const now = Date.now();
    if (
        options.respectThrottle !== false &&
        now - (lastNeedLoginReverifyAt.get(platform) ?? 0) < NEED_LOGIN_REVERIFY_MIN_INTERVAL_MS
    ) {
        return false;
    }
    lastNeedLoginReverifyAt.set(platform, now);
    verifyAccountPlatformLogin(platform, loggedInPlatforms, { force: true });
    return true;
}

/** 「猜你喜欢」的卡片：账号源可能是歌曲也可能是歌单，带判别字段给 UI 分支 */
export type IFeaturedCardItem =
    | (IMusic.IMusicItem & { cardKind: "song" })
    | (IMusic.IMusicSheetItem & { cardKind: "sheet" });

/** 首页账号卡片区的完整状态 */
export interface IAccountCardsState {
    guessYouLike: IAccountCardSection<IFeaturedCardItem>;
    userPlaylists: IAccountCardSection<IMusic.IMusicSheetItem>;
    userAlbums: IAccountCardSection<IRemoteAlbumBrief>;
    personalFm: IAccountCardSection<IMusic.IMusicItem>;
}

/**
 * 首页账号卡片区的控制器（`useAccountCards()` 的返回值）。
 *
 * 为什么要整体往下传：刷新按钮在 `home-view` 的 header 里、四区在
 * `components/AccountCards` 里，**必须共用同一个实例**。两边各调一次 hook 会拿到
 * 两份互不相通的 `state`：点了刷新，四区纹丝不动，用户看到的还是「换一批没反应」。
 */
export interface IAccountCardsController {
    /** 四区的状态 */
    state: IAccountCardsState;
    /**
     * 当前筛选平台。
     *
     * 筛选器 UI 没有「全部」了，所以正常一定是具体平台；只有「还没问到登录态」
     * 或「一家都没登录」时才是 `all`（这两种情况筛选器不渲染，或按第一个已登录平台
     * 画选中环，见 `components/PlatformFilter`）。
     */
    platform: AccountCardPlatform;
    /** 切换筛选：写 localStorage（内存态立即生效）并按新平台重取四区 */
    setPlatform: (platform: AccountCardPlatform) => void;
    /** 已登录平台（筛选器用它区分灰态 / 正常态；未登录平台也会渲染成灰块） */
    platforms: AccountCardPlatform[];
    /** 强制刷新四区；冷却期内直接 return（一个请求都不发） */
    reload: () => Promise<void>;
    /**
     * 「读取失败，请重试」按钮用：**绕过 60 秒冷却**立刻重取。
     *
     * 只用于 `error` 状态——用户看到的是「读取失败」，此时把按钮锁 60 秒毫无意义
     * （失败根本没消耗平台的推荐配额）。成功一次后仍会按正常口径打点冷却。
     */
    retry: () => Promise<void>;
    /** 是否正在刷新（按钮文案 / 禁用态） */
    refreshing: boolean;
    /** 冷却剩余秒数（0 = 可点）；每秒递减，卸载时清 interval */
    cooldownLeft: number;
}

/** 账号聚合器的分类 key（注意与 {@link AccountCardKind} 不是同一套名字，别混用） */
export type AccountFeedKindKey = "featured" | "liked" | "playlists" | "radio";

/**
 * 账号专辑聚合的返回项（**宽松版**）。
 *
 * 数据层契约给的是 `IRemoteAlbumBrief & { feedPlatform: string }`，这里用可选字段接收：
 * IPC 边界上字段真有可能缺，缺了要能跳过，而不是让整区炸掉。
 */
export interface IAccountAlbumSourceItem {
    platform?: string;
    feedPlatform?: string;
    id?: string;
    title?: string;
    artwork?: string;
    artist?: string;
    publishDate?: string;
    company?: string;
    songCount?: number;
}

/**
 * 组装账号聚合器请求（纯函数，单测用）。
 *
 * `all` **不带** `platform` 字段 —— 下游（`loadAccountFeed`）看到 `undefined` 才会
 * 轮转合并全部已登录平台；传空字符串或 `"all"` 会被当成「只取某家」而查不到东西。
 *
 * **`featured` 注入日种子**：`dayIndex` 会写进请求，让「推荐」区同一天稳定、跨天变化
 * （各平台口径见 `loadAccountFeed`）。其它分类不注入 —— 它们本来就没有「每天换一批」的诉求，
 * 硬塞只会改变既有行为。
 *
 * @param kind 聚合器分类
 * @param platform 当前筛选平台
 * @param limit 条数上限
 * @param dayIndex 本地日期天序号（默认 `getDayIndex()`；单测可注入固定值）
 * @returns 可直接交给 `loadAccountFeed` 的请求
 */
export function buildAccountFeedRequest(
    kind: AccountFeedKindKey,
    platform: AccountCardPlatform,
    limit: number = ACCOUNT_CARD_LIMIT,
    dayIndex: number = getDayIndex(),
): IAccountFeedRequest {
    const request: IAccountFeedRequest = { kind, limit };
    if (platform !== "all") {
        request.platform = platform;
    }
    if (kind === "featured") {
        request.dayIndex = dayIndex;
    }
    return request;
}

/**
 * 组装账号专辑聚合请求（纯函数，单测用）。
 *
 * @param platform 当前筛选平台
 * @param limit 条数上限
 * @returns 可直接交给 `loadAccountAlbums` 的请求
 */
export function buildAccountAlbumRequest(
    platform: AccountCardPlatform,
    limit: number = ACCOUNT_CARD_LIMIT,
): IAccountAlbumRequest {
    const request: IAccountAlbumRequest = { limit };
    if (platform !== "all") {
        request.platform = platform;
    }
    return request;
}

/** 缓存条目（`items` 为已映射好的展示数据） */
interface IAccountCardsCacheEntry {
    /** 写入时间戳（ms） */
    at: number;
    /** 本条目有效期（ms） */
    ttl: number;
    items: unknown[];
    /**
     * 写入时的区块状态（缺省视为 `ready`）。
     *
     * `ready` / `needLogin` 都会写缓存（后者用于挡 StrictMode 双挂载）；
     * 没有这个字段时，回读会把「缓存的 needLogin（items 空）」错认成
     * 「ready + 空列表」，界面上表现为该区突然变空而不是显示登录引导。
     */
    status?: IAccountCardSection<unknown>["status"];
}

/** 模块级缓存：key = `区块|已登录平台列表` */
const cache = new Map<string, IAccountCardsCacheEntry>();

/** 在途请求：同一个 key 并发调用只打一次 */
const inflight = new Map<string, Promise<IAccountCardSection<unknown>>>();

/* --------------------------------------------------------------- 刷新冷却 */
/* 时间戳放在模块级：卸载重挂载、刷新按钮与四区共用同一份冷却，谁也绕不过去。 */

/** 最近一次手动刷新**成功**的时间戳（ms）；0 = 从未刷新 */
let lastRefreshAt = 0;

/**
 * 冷却剩余整秒数（纯函数，单测用）。
 *
 * @param now 当前时间戳
 * @returns 剩余秒数；0 = 现在可以刷新
 */
export function computeAccountRefreshCooldown(now: number = Date.now()): number {
    const elapsed = now - lastRefreshAt;
    if (!Number.isFinite(elapsed) || elapsed >= ACCOUNT_REFRESH_COOLDOWN_MS) {
        return 0;
    }
    // 负数（系统时间被往回调）也按「刚刷新过」处理，宁可多等一轮也别放开风控
    return Math.ceil((ACCOUNT_REFRESH_COOLDOWN_MS - Math.max(elapsed, 0)) / 1000);
}

/**
 * 冷却期内应当**跳过请求**（纯判定，单测用）。
 *
 * @param now 当前时间戳
 * @returns `true` = 还在冷却，别发请求
 */
export function shouldSkipAccountRefresh(now: number = Date.now()): boolean {
    return computeAccountRefreshCooldown(now) > 0;
}

/**
 * 刷新成功后打点。
 *
 * 单测也用它构造 / 复位冷却态（传 0 即「从未刷新」）。
 *
 * @param now 时间戳
 */
export function markAccountRefreshDone(now: number = Date.now()): void {
    lastRefreshAt = now;
}

/* ----------------------------------------------------- 主进程刷新闸门（跨窗口） */

/**
 * 主进程闸门的 preload 桥名。
 *
 * 已与数据层确认定名（`src/preload/folia.ts` + `src/types/preload.d.ts`）。
 * 这里走**字面量常量下标**访问 `window`，所以万一哪天改名，`tsc` 会直接报错
 * 而不是静默拿到 `undefined` 退化成「没有节流」。
 */
const MAIN_REFRESH_BRIDGE_KEY = "@main/folia/refresh";

/** 主进程 `manual()` 的返回（字段都可能缺，按「缺 = 放行」处理） */
export interface IMainRefreshResult {
    /** 是否成功记了一轮刷新 */
    ok?: boolean;
    /** 是否被节流（true = 这一分钟内别人刚刷过） */
    throttled?: boolean;
    /** 还要等多少毫秒（`throttled` 时有意义） */
    retryAfterMs?: number;
}

/** 主进程刷新闸门桥 */
export interface IMainRefreshBridge {
    /** 申请一次手动刷新额度 */
    manual: () => Promise<IMainRefreshResult | null | undefined>;
}

/**
 * 取主进程刷新闸门桥（老版本 / 未注入 / 字段缺失 → `undefined`）。
 *
 * @returns 桥对象或 `undefined`
 */
export function getMainRefreshBridge(): IMainRefreshBridge | undefined {
    if (typeof window === "undefined") {
        return undefined;
    }
    const bridge = window[MAIN_REFRESH_BRIDGE_KEY];
    if (!bridge || typeof bridge.manual !== "function") {
        return undefined;
    }
    return bridge;
}

/** 闸门判定结果 */
export interface IManualRefreshGate {
    /** 是否放行 */
    allowed: boolean;
    /** 被拦时还要等多少毫秒（放行时为 0） */
    retryAfterMs: number;
    /** 这个结论来自谁：主进程 or 本地兜底 */
    source: "main" | "local";
}

/**
 * 主进程的 `retryAfterMs`（毫秒）→ `cooldownLeft`（整秒）。
 *
 * 单位必须显式换算：桥给的是毫秒，UI 的 `cooldownLeft` 是秒；直接赋值会让
 * 「还剩 42000」被当成 42000 秒。向上取整（`ceil`）是为了「还剩 0.4 秒」也显示 1，
 * 否则会出现「显示 0 秒但按钮还能点、点了又被拦」。
 *
 * 同时把超长 / 脏值夹到 `[0, ACCOUNT_REFRESH_COOLDOWN_MS]`：
 * 主进程万一算出负数或 `NaN`，UI 不能显示 `NaN 秒` 或永久倒计时。
 *
 * @param retryAfterMs 主进程给的剩余毫秒
 * @returns 用于文案的整秒数
 */
export function cooldownSecondsFromRetryAfter(retryAfterMs: number): number {
    const safe = Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
    const clamped = Math.max(0, Math.min(safe, ACCOUNT_REFRESH_COOLDOWN_MS));
    return Math.ceil(clamped / 1000);
}

/**
 * 问一次「现在能不能手动刷新」。
 *
 * ## 为什么放行判断交给主进程
 *
 * MD 首页和 F（Folia）各有一份 60 秒计时时，先点 MD 再点 F 会**一分钟打两轮请求**——
 * 风控只认请求次数，不认你有几个窗口。主进程是唯一能同时看见两边的地方，
 * 所以「谁先刷的、还剩多久」由它裁决。
 *
 * ## 优先级
 *
 * 1. 有桥且 `manual()` 明确说 `throttled` → **拦**，按 `retryAfterMs` 倒计时；
 * 2. 有桥且没被节流 → **放行**（即便本地 `lastRefreshAt` 还在冷却 —— 主进程比本地权威）；
 * 3. 桥不存在（老版本 / 未注入）或 `manual()` 抛错 → 回落到本地 60 秒判定。
 *    节流**查询**失败不该让刷新变不可用，那是把容灾做反了。
 *
 * @param now 当前时间戳（本地兜底判定用）
 * @param readBridge 桥读取器（单测注入）
 * @returns 闸门结论
 */
export async function resolveManualRefreshGate(
    now: number = Date.now(),
    readBridge: () => IMainRefreshBridge | undefined = getMainRefreshBridge,
): Promise<IManualRefreshGate> {
    const bridge = readBridge();
    if (bridge) {
        try {
            const result = await bridge.manual();
            if (result && result.throttled === true) {
                const raw = Number(result.retryAfterMs);
                const retryAfterMs = Number.isFinite(raw) && raw > 0 ? raw : 0;
                return { allowed: false, retryAfterMs, source: "main" };
            }
            return { allowed: true, retryAfterMs: 0, source: "main" };
        } catch (error) {
            console.warn("[home-feed] 主进程刷新闸门查询失败，回落本地冷却判定", error);
        }
    }
    const leftMs = computeAccountRefreshCooldown(now) * 1000;
    return { allowed: leftMs === 0, retryAfterMs: leftMs, source: "local" };
}

/** 手动刷新流程的依赖（单测注入；正常运行全部走默认值） */
export interface IManualRefreshDeps {
    /** 真正取数（hook 里是 `run(true, platform)`） */
    load: () => Promise<void>;
    /** 清缓存（默认 {@link clearAccountCardsCache}） */
    reset?: () => void;
    /** 成功后打点（默认 {@link markAccountRefreshDone}） */
    mark?: (now: number) => void;
    /** 闸门（默认 {@link resolveManualRefreshGate}） */
    gate?: () => Promise<IManualRefreshGate>;
}

/** 手动刷新的结果 */
export interface IManualRefreshOutcome {
    /** 是否真的发起了刷新 */
    refreshed: boolean;
    /** 被拦时还要等多少毫秒 */
    retryAfterMs: number;
}

/**
 * 手动刷新的完整流程（不含 React 状态，单测直接调）。
 *
 * 顺序是**先问闸门、再动缓存**：被节流时连 `clearAccountCardsCache()` 都不能执行，
 * 否则「刷了个寂寞」—— 用户看到骨架屏闪过、内容却还是旧的。
 *
 * @param deps 依赖（默认走真实实现）
 * @returns 刷新结果
 */
export async function performManualRefresh(
    deps: IManualRefreshDeps,
): Promise<IManualRefreshOutcome> {
    const gate = await (deps.gate ?? resolveManualRefreshGate)();
    if (!gate.allowed) {
        return { refreshed: false, retryAfterMs: gate.retryAfterMs };
    }
    (deps.reset ?? clearAccountCardsCache)();
    await deps.load();
    (deps.mark ?? markAccountRefreshDone)(Date.now());
    return { refreshed: true, retryAfterMs: 0 };
}

/* ------------------------------------------------------------- 平台筛选值 */

/**
 * 归一筛选平台（纯函数，单测用）：任何非法值都退化成 `all`。
 *
 * localStorage 里可能是旧版本写下的脏值（`"qq"` / `""` / `"ALL "`），
 * 直接信任它会让四区请求带上一个下游不认识的平台，结果整页空白。
 *
 * @param value 原始值
 * @returns 合法的筛选平台
 */
export function normalizeAccountCardPlatform(value: unknown): AccountCardPlatform {
    if (typeof value !== "string") {
        return "all";
    }
    const key = value.trim().toLowerCase();
    /**
     * ⚠️ 这里**必须查 {@link ACCOUNT_CARD_PLATFORMS}**，不能再写 `key === "wy" || ...`
     * 这种三元硬编码：加汽水 / 波点时漏改这一处，用户点了图标会被归一成 `all`，
     * 表现为「切到汽水没反应、内容还是混排的」。
     */
    return (ACCOUNT_CARD_PLATFORMS as readonly string[]).includes(key)
        ? (key as AccountCardPlatform)
        : "all";
}

/**
 * 挑一个默认筛选平台（纯函数，单测用）。
 *
 * @param loggedIn 已登录平台（顺序即优先级）
 * @returns 第一个已登录平台；一家都没登录时返回 `all`（此时筛选器不渲染，四区走登录引导）
 */
export function pickDefaultAccountCardPlatform(
    loggedIn: readonly AccountCardPlatform[],
): AccountCardPlatform {
    return loggedIn[0] ?? "all";
}

/**
 * 把「上次的选择」落到当前真的可用的平台上（纯函数，单测用）。
 *
 * 筛选器 UI 已经没有「全部」这一项了，`all` 只剩两种情况：**旧版 localStorage 的残留值**，
 * 以及「一个平台都没登录」。这两种都不能直接拿去取数（前者会让用户看到三家混排却
 * 没有任何图标亮着），所以统一落到第一个已登录平台。
 *
 * @param preferred 上次记住的平台（可能是 `all` / 已退出登录的平台）
 * @param loggedIn 当前已登录平台
 * @returns 可显示、可取数的平台
 */
export function resolveAccountCardPlatform(
    preferred: AccountCardPlatform,
    loggedIn: readonly AccountCardPlatform[],
): AccountCardPlatform {
    if (preferred !== "all" && loggedIn.includes(preferred)) {
        return preferred;
    }
    return pickDefaultAccountCardPlatform(loggedIn);
}

/**
 * 读持久化的筛选平台（首页 / 收藏专辑页共用，靠 key 区分）。
 *
 * @param storageKey {@link ACCOUNT_PLATFORM_STORAGE_KEYS} 里的 key
 * @returns 上次选择；无值 / 非法 / 存储不可用 = `all`
 */
export function readStoredAccountPlatform(storageKey: string): AccountCardPlatform {
    if (typeof window === "undefined") {
        return "all";
    }
    try {
        return normalizeAccountCardPlatform(window.localStorage?.getItem(storageKey));
    } catch {
        return "all";
    }
}

/**
 * 写持久化的筛选平台。
 *
 * @param storageKey {@link ACCOUNT_PLATFORM_STORAGE_KEYS} 里的 key
 * @param platform 筛选平台
 */
export function writeStoredAccountPlatform(
    storageKey: string,
    platform: AccountCardPlatform,
): void {
    if (typeof window === "undefined") {
        return;
    }
    try {
        window.localStorage?.setItem(storageKey, platform);
    } catch (error) {
        // 隐私模式 / 配额满：本次会话内筛选照样生效，只是下次启动回到「全部」
        console.warn("[home-feed] 平台筛选写入失败（本次仍生效）", error);
    }
}

/**
 * 读首页四区的筛选平台。
 *
 * @returns 上次选择；无值 / 非法 = `all`
 */
function readStoredAccountCardPlatform(): AccountCardPlatform {
    return readStoredAccountPlatform(PLATFORM_STORAGE_KEY);
}

/**
 * 写首页四区的筛选平台。
 *
 * @param platform 筛选平台
 */
function writeStoredAccountCardPlatform(platform: AccountCardPlatform): void {
    writeStoredAccountPlatform(PLATFORM_STORAGE_KEY, platform);
}

/**
 * 缓存是否还能直接用（纯函数，单测用）。
 *
 * @param entry 缓存条目（可能不存在）
 * @param now 当前时间戳
 * @returns 是否命中
 */
export function isCacheFresh(
    entry: IAccountCardsCacheEntry | null | undefined,
    now: number,
): boolean {
    if (!entry || !Array.isArray(entry.items)) {
        return false;
    }
    return now - entry.at < entry.ttl;
}

/**
 * 带平台维度的缓存 key（纯函数，单测用）。
 *
 * 两个维度都要进 key：
 * - 已登录平台列表**排序后**再拼：登录顺序不该影响命中，但「登录了谁」必须影响；
 * - 筛选平台：`all`（轮转合并）与 `wy`（只有网易云）是两份完全不同的数据。
 *
 * 第三个可选维度 `dayIndex`：**只对「推荐（guessYouLike）」生效**。它把天序号拼进 key，
 * 避免跨天首次加载命中昨日缓存（缓存 TTL 只有 5 分钟，但 00:00 前后刚取过的数据会跨天残留）。
 * 其它区块即使传了 `dayIndex` 也**不进 key** —— 保证它们的缓存行为与改造前逐字一致。
 *
 * @param kind 区块 key
 * @param platforms 已登录平台（ wy / tx / kg …）
 * @param platform 当前筛选平台
 * @param dayIndex 本地日期天序号（仅「推荐」使用；其它区块忽略）
 * @returns 缓存 key
 */
export function accountCardCacheKey(
    kind: AccountCardKind,
    platforms: readonly string[] = [],
    platform: AccountCardPlatform = "all",
    dayIndex?: number,
): string {
    const loggedIn = [...platforms].sort().join(",") || "none";
    const base = `${kind}|${loggedIn}|${platform}`;
    const useDay = kind === "guessYouLike" && typeof dayIndex === "number" && Number.isFinite(dayIndex);
    return useDay ? `${base}|day${Math.floor(dayIndex as number)}` : base;
}

/** 当前已登录的平台 key（桥缺失 / 请求失败时为空数组） */
async function loggedInPlatforms(): Promise<string[]> {
    try {
        const accounts = await PlatformAuth.getAccounts();
        return accounts
            .filter((account) => account?.status === "loggedIn" && Boolean(account.platform))
            .map((account) => account.platform);
    } catch {
        return [];
    }
}

/**
 * 已登录且**可筛选**的平台（顺序固定 wy → tx → kg）。
 *
 * 筛选器用它区分「正常 / 灰态」：未登录的平台**也会渲染**（灰块 + 点击跳登录），
 * 只是不能选中。首页四区与收藏专辑页共用（后者只需要这一份列表，不需要首页那套缓存 / 冷却）。
 *
 * @returns 已登录平台列表
 */
export async function getLoggedInAccountPlatforms(): Promise<AccountCardPlatform[]> {
    const loggedIn = new Set(await loggedInPlatforms());
    return ACCOUNT_CARD_PLATFORMS.filter((platform) => loggedIn.has(platform));
}


/**
 * 清空账号卡片缓存（登录状态变化 / 手动重试时调用）。
 */
export function clearAccountCardsCache(): void {
    cache.clear();
    inflight.clear();
}

/**
 * `MeloSong` → 播放核心要的 `IMusic.IMusicItem`。
 *
 * 保留给私藏专辑页等 QQ 数据面的调用方；账号 5 分类的歌曲映射见
 * {@link toAccountSongItem}。
 *
 * @param song 归一后的 QQ 歌曲
 * @returns 可直接进队列的歌曲项
 */
export function toMusicItem(song: QqApi.IMeloSong): IMusic.IMusicItem {
    return {
        id: song.id,
        platform: "tx",
        title: song.name,
        artist: song.singer ?? "",
        album: song.album,
        artwork: song.cover,
        duration: song.duration,
    };
}

/**
 * `MeloPlaylist` → 歌单卡片要的 `IMusic.IMusicSheetItem`。
 *
 * @param playlist 归一后的 QQ 歌单
 * @returns 歌单卡片数据
 */
export function toMusicSheetItem(playlist: QqApi.IMeloPlaylist): IMusic.IMusicSheetItem {
    return {
        id: playlist.id,
        platform: "tx",
        title: playlist.name,
        artwork: playlist.cover,
        artist: playlist.creator,
        worksNum: playlist.songCount,
        playCount: playlist.playCount,
    };
}

/**
 * `MeloAlbum` → 专辑卡片要的 `IRemoteAlbumBrief`。
 *
 * @param album 归一后的 QQ 专辑
 * @returns 专辑卡片数据
 */
export function toAlbumBrief(album: QqApi.IMeloAlbum): IRemoteAlbumBrief {
    return {
        platform: "tx",
        id: album.albumMid,
        title: album.name,
        artwork: album.cover,
        artist: album.singer,
        publishDate: album.publishTime,
        songCount: album.trackCount,
    };
}

/**
 * 把上游分页收敛成区块状态（QQ 数据面专用，纯函数，单测用）。
 *
 * 状态判定顺序：`needLogin` > `error` / 空列表 > `ready`。
 *
 * @param page 上游分页
 * @param map 单条映射
 * @returns 区块状态（不会抛错）
 */
export function toAccountCardSection<T, U>(
    page: QqApi.IMeloPage<T> | null | undefined,
    map: (item: T) => U,
): IAccountCardSection<U> {
    if (!page) {
        return { status: "hidden", items: [] };
    }
    if (page.needLogin) {
        return { status: "needLogin", items: [] };
    }
    if (page.error || !Array.isArray(page.items) || page.items.length === 0) {
        return { status: "hidden", items: [] };
    }
    const items = page.items
        .filter((item): item is T => Boolean(item))
        .map(map)
        .slice(0, ACCOUNT_CARD_LIMIT);
    if (items.length === 0) {
        return { status: "hidden", items: [] };
    }
    return { status: "ready", items };
}

/** 账号源歌曲 → 卡片项（平台角标来自聚合器，直接沿用） */
export function toAccountSongItem(song: IRemoteSong): IFeaturedCardItem {
    return {
        cardKind: "song",
        id: song.id,
        platform: song.platform,
        title: song.title,
        artist: song.artist,
        artwork: song.artwork,
        duration: song.duration,
        album: song.album,
    } as IFeaturedCardItem;
}

/** 账号源歌单 → 卡片项 */
export function toAccountSheetItem(sheet: IRemoteSheetBrief): IFeaturedCardItem {
    return {
        cardKind: "sheet",
        id: sheet.id,
        platform: sheet.platform,
        title: sheet.title,
        artwork: sheet.artwork,
        artist: sheet.creator,
        worksNum: sheet.songCount,
        playCount: sheet.playCount,
    } as IFeaturedCardItem;
}

/**
 * 账号源分页 → 区块状态（纯函数，单测用）。
 *
 * `needLogin` 优先于「没有数据」：用户该看到的是登录引导，不是空白。
 * 歌曲页与歌单页按 `itemType` 分别映射，UI 靠 `cardKind` 决定用哪种卡片。
 *
 * @param page 聚合器返回的一页
 * @param onlyItemType 只接受某一种条目类型（电台只吃 song）；不传 = 两种都接受
 * @returns 区块状态
 */
export function toAccountFeedSection(
    page: IAccountFeedPage | null | undefined,
    onlyItemType?: "song" | "sheet",
): IAccountCardSection<IFeaturedCardItem> {
    if (!page) {
        return { status: "hidden", items: [] };
    }
    if (page.needLogin) {
        return { status: "needLogin", items: [] };
    }
    if (!page.available || !Array.isArray(page.items) || page.items.length === 0) {
        return { status: "hidden", items: [] };
    }
    if (onlyItemType && page.itemType !== onlyItemType) {
        return { status: "hidden", items: [] };
    }
    const items: IFeaturedCardItem[] = [];
    for (const item of page.items as IAccountFeedItem[]) {
        if (!item?.id) {
            continue;
        }
        if (page.itemType === "sheet") {
            items.push(toAccountSheetItem(item as IRemoteSheetBrief));
        } else {
            items.push(toAccountSongItem(item as IRemoteSong));
        }
        if (items.length >= ACCOUNT_CARD_LIMIT) {
            break;
        }
    }
    return items.length ? { status: "ready", items } : { status: "hidden", items: [] };
}

/**
 * 合并 `liked` + `playlists` 两页为「收藏歌单」一区（纯函数，单测用）。
 *
 * 任一页有数据就展示；只有两边都 `needLogin` 时才显示登录引导。
 * 去重键 `platform:id`，避免同平台同一张歌单被两页重复塞进来。
 *
 * @param pages 两个分类的返回（顺序 liked → playlists）
 * @returns 歌单区状态
 */
export function mergeAccountFeedSheets(
    pages: readonly (IAccountFeedPage | null | undefined)[],
): IAccountCardSection<IMusic.IMusicSheetItem> {
    const list = pages.filter((page): page is IAccountFeedPage => Boolean(page));
    if (list.length === 0) {
        return { status: "hidden", items: [] };
    }
    if (list.every((page) => page.needLogin)) {
        return { status: "needLogin", items: [] };
    }
    const items: IMusic.IMusicSheetItem[] = [];
    const seen = new Set<string>();
    for (const page of list) {
        if (!page.available || page.itemType !== "sheet" || !Array.isArray(page.items)) {
            continue;
        }
        for (const raw of page.items as IAccountFeedItem[]) {
            if (!raw?.id) {
                continue;
            }
            const key = `${raw.platform ?? raw.feedPlatform}:${raw.id}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            items.push({
                id: raw.id,
                /**
                 * `platform` 缺失时用 `feedPlatform` 兜底：卡片角标和
                 * `/main/musicsheet/:platform/:id` 路由都读这个字段，
                 * 落成 `undefined` 会变成一张点不动的歌单。
                 */
                platform: (raw.platform ?? raw.feedPlatform) as IMusic.IMusicSheetItem["platform"],
                title: (raw as IRemoteSheetBrief).title,
                artwork: raw.artwork,
                artist: (raw as IRemoteSheetBrief).creator,
                worksNum: (raw as IRemoteSheetBrief).songCount,
                playCount: raw.playCount,
            });
            if (items.length >= ACCOUNT_CARD_LIMIT) {
                break;
            }
        }
        if (items.length >= ACCOUNT_CARD_LIMIT) {
            break;
        }
    }
    return items.length ? { status: "ready", items } : { status: "hidden", items: [] };
}

/**
 * 猜你喜欢：平台推送（featured，可能是歌曲也可能是歌单）。
 *
 * @param platform 筛选平台；`all` = 不传，下游轮转合并全部已登录平台
 * @param dayIndex 本地日期天序号（注入请求，决定各平台的日轮换；默认取当天）
 */
async function loadFeatured(
    platform: AccountCardPlatform,
    dayIndex: number = getDayIndex(),
): Promise<IAccountCardSection<IFeaturedCardItem>> {
    return toAccountFeedSection(
        await loadAccountFeed(buildAccountFeedRequest("featured", platform, ACCOUNT_CARD_LIMIT, dayIndex)),
    );
}

/**
 * 收藏歌单：我喜欢 + 收藏/创建歌单。
 *
 * @param platform 筛选平台
 */
async function loadUserPlaylists(
    platform: AccountCardPlatform,
): Promise<IAccountCardSection<IMusic.IMusicSheetItem>> {
    const [liked, playlists] = await Promise.all([
        loadAccountFeed(buildAccountFeedRequest("liked", platform)),
        loadAccountFeed(buildAccountFeedRequest("playlists", platform)),
    ]);
    return mergeAccountFeedSheets([liked, playlists]);
}

/**
 * 账号专辑源 → 专辑卡片（纯函数，单测用）。
 *
 * `platform` **必须保留**：卡片角标（`showPlatform`）和点击路由
 * `/main/album/:platform/:id` 都靠它，丢了就只能显示一张点不动的图。
 *
 * @param album 聚合器返回的专辑
 * @returns 卡片数据；缺 `platform` / `id` 时返回 `null`（调用方跳过）
 */
export function toAccountAlbumItem(
    album: IAccountAlbumSourceItem | null | undefined,
): IRemoteAlbumBrief | null {
    if (!album || !album.id) {
        return null;
    }
    const platform = album.platform ?? album.feedPlatform;
    if (!platform) {
        return null;
    }
    return {
        platform: platform as IRemoteAlbumBrief["platform"],
        id: album.id,
        title: album.title ?? "",
        artwork: album.artwork,
        artist: album.artist,
        publishDate: album.publishDate,
        company: album.company,
        songCount: album.songCount,
    };
}

/**
 * 私藏专辑：跨平台账号专辑（wy / tx / kg）。
 *
 * 不再只走 qq-api 的 `getUserAlbums` —— 那条链路只有 QQ 一家，
 * 用户只登录网易云时这一区永远是空的。聚合器统一三家，`all` 时按平台轮转合并。
 *
 * @param platform 筛选平台
 */
async function loadUserAlbums(
    platform: AccountCardPlatform,
): Promise<IAccountCardSection<IRemoteAlbumBrief>> {
    const page = await loadAccountAlbums(buildAccountAlbumRequest(platform));
    if (!page) {
        return { status: "hidden", items: [] };
    }
    if (page.needLogin) {
        return { status: "needLogin", items: [] };
    }
    if (!page.available || !Array.isArray(page.items) || page.items.length === 0) {
        return { status: "hidden", items: [] };
    }
    const items: IRemoteAlbumBrief[] = [];
    for (const raw of page.items) {
        const mapped = toAccountAlbumItem(raw);
        if (!mapped) {
            continue;
        }
        items.push(mapped);
        if (items.length >= ACCOUNT_CARD_LIMIT) {
            break;
        }
    }
    return items.length ? { status: "ready", items } : { status: "hidden", items: [] };
}

/**
 * 电台（原私人 FM）：跨平台 radio 歌曲流。
 *
 * @param platform 筛选平台
 */
async function loadRadio(
    platform: AccountCardPlatform,
): Promise<IAccountCardSection<IMusic.IMusicItem>> {
    const section = toAccountFeedSection(
        await loadAccountFeed(buildAccountFeedRequest("radio", platform)),
        "song",
    );
    return {
        status: section.status,
        items: section.items.filter((item): item is IMusic.IMusicItem & { cardKind: "song" } =>
            item.cardKind === "song",
        ),
    };
}

/**
 * 带缓存 + 在途合并的取数。
 *
 * @param key 缓存 key（已含平台维度）
 * @param force 忽略缓存
 * @param loader 真实取数
 * @param loggedIn 当前请求范围内是否存在已登录平台。
 *                 `needLogin` 只有在**确认未登录**（`false`）时才写负缓存 —— 已登录平台
 *                 出现的 `needLogin` 是上游 `auth-required` 抖动（假未登录），
 *                 若照样缓存 30 秒，会把「一次抖动」固化成「半分钟都显示登录引导 / 读取失败」。
 * @returns 区块状态
 */
async function withCache<T>(
    key: string,
    force: boolean,
    loader: () => Promise<IAccountCardSection<T>>,
    loggedIn: boolean,
): Promise<IAccountCardSection<T>> {
    const pending = inflight.get(key);
    if (pending && !force) {
        return pending as Promise<IAccountCardSection<T>>;
    }

    const cached = cache.get(key);
    if (!force && isCacheFresh(cached, Date.now())) {
        return {
            status: cached?.status ?? "ready",
            items: (cached?.items ?? []) as T[],
        };
    }

    const task = (async (): Promise<IAccountCardSection<T>> => {
        let result: IAccountCardSection<T>;
        try {
            result = await loader();
        } catch (error) {
            // 失败静默：首页是附加内容，不能因为一个区块把整页搞成错误态
            console.warn(`[home-feed] 账号卡片「${key}」加载失败`, error);
            result = { status: "hidden", items: [] };
        }

        /**
         * 一次失败 / 误判**不能击穿已经展示过的内容**（真机 bug：切到汽水时先看到
         * 收藏歌单、1 秒后变成「登录后显示」）。缓存里若已有非空的好数据，就保住它，
         * 并把最新结果当作「一次失败的刷新」丢弃 —— 用户不会看到内容闪退。
         */
        const servable = preferLastGoodSection(result, cached);
        if (servable.status === "ready") {
            cache.set(key, {
                at: Date.now(),
                ttl: CACHE_TTL_MS,
                items: servable.items,
                status: "ready",
            });
            return servable;
        }
        /**
         * 负缓存只记「**确认未登录**」：平台不在已登录列表时，`needLogin` 才是真的未登录，
         * 缓存 30 秒挡住 StrictMode 双挂载即可。已登录平台的 `needLogin` 是上游
         * `auth-required` 抖动（假未登录），**不写**负缓存 —— 否则一次抖动会固化半分钟，
         * 期间用户重进四区都命中这条假数据。
         */
        if (result.status === "needLogin" && !loggedIn) {
            cache.set(key, {
                at: Date.now(),
                ttl: NEED_LOGIN_TTL_MS,
                items: [],
                status: "needLogin",
            });
        }
        return result;
    })();

    inflight.set(key, task as Promise<IAccountCardSection<unknown>>);
    try {
        return await task;
    } finally {
        inflight.delete(key);
    }
}

/**
 * 该平台的首页内容区是否要加载某个在线模块（纯函数，单测用）。
 *
 * 能力矩阵的唯一真源是 {@link modulesForPlatform}：模块不在矩阵里就**一个请求都不发**。
 * 典型例子是汽水 —— 2026-12-01 取消「推荐」分类后，`featured`（`feed_modes` 场景）
 * 只由刷歌页的模式菜单按需读取，首页不该再白打一轮；汽水也没有「收藏专辑」模块，
 * 同理跳过 `user_albums`。
 *
 * `all`（还没落到具体平台）时保持全量取数，行为与改造前一致。
 *
 * @param platform 当前筛选平台
 * @param module 在线模块 key（`radio` / `recommended` / `playlists` / `albumCollections`）
 * @returns 是否需要取数
 */
export function shouldLoadAccountCardModule(
    platform: AccountCardPlatform,
    module: HomeOnlineModuleKey,
): boolean {
    if (platform === "all") {
        return true;
    }
    return modulesForPlatform(platform).includes(module);
}

/** 不加载的模块占位状态（`hidden` 不渲染、不缓存） */
function hiddenSection<T>(): IAccountCardSection<T> {
    return { status: "hidden", items: [] };
}

/**
 * 一次性加载四个区块。
 *
 * 四区各自独立：一个失败不影响其它区，全部 resolve 后返回完整状态。
 * 不在当前平台能力矩阵里的模块直接返回 `hidden`、**不发请求**
 * （见 {@link shouldLoadAccountCardModule}）。
 *
 * @param options `force: true` 忽略缓存；`platform` 筛选平台（非法值按 `all` 处理）
 * @returns 四区状态
 */
export async function loadAccountCards(
    options: { force?: boolean; platform?: AccountCardPlatform } = {},
): Promise<IAccountCardsState> {
    const force = options.force === true;
    const platform = normalizeAccountCardPlatform(options.platform);
    const platforms = await loggedInPlatforms();
    /**
     * 本次请求范围内是否「已登录」。
     *
     * - 具体平台：该平台在已登录列表里才算已登录（否则它的 `needLogin` 是真的未登录）；
     * - `all`：只要存在任一已登录平台，`all` 聚合出的 `needLogin` 就只可能是抖动。
     *
     * 用于 {@link withCache} 的负缓存判定（见其 `loggedIn` 参数）。
     */
    const loggedInForCache =
        platform === "all" ? platforms.length > 0 : platforms.includes(platform);
    /**
     * 本地日期天序号：**同一次加载内算一次**，同时用于「推荐」的缓存 key 与请求注入，
     * 保证两者读到同一天（避免 00:00 边界前后 key 与请求落到不同天）。
     */
    const dayIndex = getDayIndex();
    /** 缓存 key 同时带「已登录平台」和「筛选平台」两个维度 */
    const key = (kind: AccountCardKind): string =>
        accountCardCacheKey(
            kind,
            platforms,
            platform,
            /** 只有「推荐」带日期维度：跨天不命中昨日缓存，其它区块 key 不变 */
            kind === "guessYouLike" ? dayIndex : undefined,
        );
    const wanted = (module: HomeOnlineModuleKey): boolean =>
        shouldLoadAccountCardModule(platform, module);
    const [guessYouLike, userPlaylists, userAlbums, personalFm] = await Promise.all([
        wanted("recommended")
            ? withCache(key("guessYouLike"), force, () => loadFeatured(platform, dayIndex), loggedInForCache)
            : Promise.resolve(hiddenSection<IFeaturedCardItem>()),
        wanted("playlists")
            ? withCache(key("userPlaylists"), force, () => loadUserPlaylists(platform), loggedInForCache)
            : Promise.resolve(hiddenSection<IMusic.IMusicSheetItem>()),
        wanted("albumCollections")
            ? withCache(key("userAlbums"), force, () => loadUserAlbums(platform), loggedInForCache)
            : Promise.resolve(hiddenSection<IRemoteAlbumBrief>()),
        wanted("radio")
            ? withCache(key("personalFm"), force, () => loadRadio(platform), loggedInForCache)
            : Promise.resolve(hiddenSection<IMusic.IMusicItem>()),
    ]);

    /**
     * **登录态回流**：已登录平台却被上游报成 `needLogin`（`auth-required` 抖动 / 会话未就绪）
     * 时，主动强制校验一次登录态 —— 让主进程用 `checkLogin` 的权威结论纠正（失效则
     * `markExpired` + 广播、有效则 `markLoggedIn` 补资料），而不是把这半分钟都当成「需要登录」。
     *
     * 用一个独立于普通 30 秒节流的「回流闸」（{@link NEED_LOGIN_REVERIFY_MIN_INTERVAL_MS}）
     * 兜底，保证一次失败最多回流一次，避免 `checkLogin → accountsChanged → 重取 → 再校验`
     * 的无限自激。
     */
    if (
        needsForcedLoginReverify(
            [guessYouLike, userPlaylists, userAlbums, personalFm],
            platform,
            platforms,
        )
    ) {
        // 与 retry() 共用同一张「强制回流时间戳」，一次点击最多一次 checkLogin（30 秒闸防自激）
        forceReverifyLogin(platform, platforms as AccountCardPlatform[], { respectThrottle: true });
    }

    /**
     * 有已登录平台时，`needLogin` 一定不是真的「需要登录」——见
     * {@link demoteNeedLoginToError}。这是「汽水切过去闪一下变登录提示」的最终防线：
     * 即便上游把一次会话抖动误报成未登录，也只会显示「读取失败，请重试」，
     * 不会把已登录用户导流去登录。
     */
    const hasLoggedInPlatform = platforms.length > 0;
    return {
        guessYouLike: demoteNeedLoginToError(guessYouLike, hasLoggedInPlatform),
        userPlaylists: demoteNeedLoginToError(userPlaylists, hasLoggedInPlatform),
        userAlbums: demoteNeedLoginToError(userAlbums, hasLoggedInPlatform),
        personalFm: demoteNeedLoginToError(personalFm, hasLoggedInPlatform),
    };
}

/**
 * 四个区都还是「加载中」的初始状态。
 *
 * @returns 初始状态（每次调用返回新对象，避免共享引用被改）
 */
export function createLoadingState(): IAccountCardsState {
    const loading = <T,>(): IAccountCardSection<T> => ({ status: "loading", items: [] });
    return {
        guessYouLike: loading(),
        userPlaylists: loading(),
        userAlbums: loading(),
        personalFm: loading(),
    };
}

/**
 * 首页账号卡片区的 React hook。
 *
 * - 挂载时按当前筛选平台读缓存 / 取数；
 * - 切换筛选：写 localStorage，四区按新平台重取（缓存 key 带平台维度，不必清缓存）；
 * - 订阅 `platform-auth` 的账号变更：登录 / 退出后清缓存并重取；
 * - `reload()` 给「刷新 / 重试」按钮用，**60 秒冷却期内一个请求都不发**。
 *
 * ⚠️ 全首页只能有一个实例：刷新按钮在 header、四区在 `AccountCards`，
 * 必须由 `home-view` 调一次再把 controller 传下去。
 *
 * @returns 控制器（见 {@link IAccountCardsController}）
 */
export function useAccountCards(): IAccountCardsController {
    const [state, setState] = useState<IAccountCardsState>(createLoadingState);
    const [platform, setPlatformState] = useState<AccountCardPlatform>(
        readStoredAccountCardPlatform,
    );
    const [platforms, setPlatforms] = useState<AccountCardPlatform[]>([]);
    /**
     * 已登录平台是否已经问过一次主进程。
     *
     * 为什么需要它：localStorage 里可能是旧版本写下的 `all`（UI 已经没有「全部」这一项）。
     * 直接拿 `all` 取数会白打一轮「三家轮转合并」，界面还会先闪一次混排再落到单片平台。
     * 所以**首次取数等登录态就位**，由 {@link syncPlatforms} 一次性落到正确的平台。
     */
    const [platformsReady, setPlatformsReady] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [cooldownLeft, setCooldownLeft] = useState<number>(() =>
        computeAccountRefreshCooldown(),
    );
    /** 倒计时重启编号：每次刷新成功 +1，让下面的 effect 重新起 interval */
    const [cooldownTick, setCooldownTick] = useState(0);

    /** 组件是否还挂着：异步回来时别 setState（React 会报卸载后更新） */
    const aliveRef = useRef(true);
    /** 当前筛选平台（给不需要重建的订阅 / 回调读最新值，不触发重渲染） */
    const platformRef = useRef<AccountCardPlatform>(platform);
    /** 当前已登录平台列表（刷新时校验登录态要读最新值，不触发重渲染） */
    const platformsRef = useRef<AccountCardPlatform[]>([]);
    /** 请求序号：平台切换 / 账号变更时，晚到的旧响应必须被丢掉 */
    const requestSeqRef = useRef(0);
    /** 同一实例内的连点保护（冷却按「成功一次」计时，在途期间不能被绕开） */
    const refreshingRef = useRef(false);

    const run = useCallback(async (force: boolean, target: AccountCardPlatform) => {
        requestSeqRef.current += 1;
        const seq = requestSeqRef.current;
        const next = await loadAccountCards({ force, platform: target });
        if (!aliveRef.current || seq !== requestSeqRef.current) {
            return;
        }
        setState(next);
    }, []);

    /**
     * 同步「已登录平台列表」，并把筛选平台落到一个**真的能显示**的值上。
     *
     * 落值规则见 {@link resolveAccountCardPlatform}：上次选的平台仍在线就原样保留，
     * 否则落到第一个已登录平台（旧版存下的 `all` 也走这条路）。
     *
     * 只有「旧值 `all`」这一种情况会顺手改写 localStorage 做一次性迁移；
     * 单纯因为退出登录造成的临时回落**不覆盖**用户记忆 —— 重新登录回来还是上次的选择。
     */
    const syncPlatforms = useCallback(async () => {
        const list = await getLoggedInAccountPlatforms();
        if (!aliveRef.current) {
            return;
        }
        setPlatforms(list);
        platformsRef.current = list;
        const current = platformRef.current;
        const next = resolveAccountCardPlatform(current, list);
        if (next !== current) {
            platformRef.current = next;
            setPlatformState(next);
            if (current === "all" && next !== "all") {
                writeStoredAccountCardPlatform(next);
            }
        }
        setPlatformsReady(true);
    }, []);

    const setPlatform = useCallback((next: AccountCardPlatform) => {
        const normalized = normalizeAccountCardPlatform(next);
        /**
         * 点的是当前已选平台：什么都不做。
         *
         * 必须早退——否则下面会把 state 清成 loading，而 `setPlatformState(同值)`
         * 被 React 忽略、取数 effect 不重跑，界面就永久卡在骨架屏。
         */
        if (normalized === platformRef.current) {
            return;
        }
        /**
         * 切换平台时**立刻**做三件事（这是「不闪烁」的关键）：
         * 1. 递增请求代际号，作废上一个平台所有在途请求 —— 旧平台的响应晚到也不会
         *    覆盖新平台的状态（原代码只在 `run` 里递增，切平台到新 effect 跑起来之间
         *    有一段窗口期）；
         * 2. 把四区置回 loading，先给骨架屏，**不**让上一个平台的数据以新平台的身份
         *    短暂露脸（真机上表现为「闪一下旧歌单」）；
         * 3. 再落新平台，触发下面的取数 effect。
         */
        requestSeqRef.current += 1;
        setState(createLoadingState());
        writeStoredAccountCardPlatform(normalized);
        platformRef.current = normalized;
        setPlatformState(normalized);
    }, []);

    /**
     * 按主进程给出的剩余时间点亮本地倒计时。
     *
     * 两件事一起做，缺一不可：
     * 1. 把「上次刷新时间」往回拨 `60s - retryAfterMs` —— 既是给 `lastRefreshAt` 打点
     *    （桥哪天失效时本地兜底不会瞬间变成「可刷」），也让 1 秒一跳的 interval
     *    继续用同一套算法算出正确的剩余秒数；
     * 2. 立刻把 `cooldownLeft`（**秒**）按 `Math.ceil(retryAfterMs / 1000)` 写进 state，
     *    不必等下一次 tick 才显示 —— 见 {@link cooldownSecondsFromRetryAfter}。
     *
     * @param retryAfterMs 主进程要求的剩余毫秒
     */
    const applyExternalCooldown = useCallback((retryAfterMs: number) => {
        const seconds = cooldownSecondsFromRetryAfter(retryAfterMs);
        markAccountRefreshDone(Date.now() - (ACCOUNT_REFRESH_COOLDOWN_MS - seconds * 1000));
        setCooldownLeft(seconds);
        setCooldownTick((tick) => tick + 1);
    }, []);

    /**
     * 强制刷新四区。
     *
     * 放行判断以**主进程**为准（MD / F 共用一份 60 秒计时，见
     * {@link resolveManualRefreshGate}）；被节流时只点亮倒计时，
     * **不清缓存、不发任何请求**。
     */
    const reload = useCallback(async (): Promise<void> => {
        if (refreshingRef.current) {
            return;
        }
        refreshingRef.current = true;
        setRefreshing(true);
        try {
            // 刷新时也顺手校验一次登录态（不阻塞、不 await）：失效由主进程广播
            verifyAccountPlatformLogin(platformRef.current, platformsRef.current);
            const outcome = await performManualRefresh({
                load: () => run(true, platformRef.current),
            });
            if (!outcome.refreshed) {
                applyExternalCooldown(outcome.retryAfterMs);
                return;
            }
            setCooldownLeft(computeAccountRefreshCooldown());
            setCooldownTick((tick) => tick + 1);
        } finally {
            refreshingRef.current = false;
            if (aliveRef.current) {
                setRefreshing(false);
            }
        }
    }, [applyExternalCooldown, run]);

    /**
     * 「读取失败，请重试」/「重新登录」按钮：绕过 60 秒冷却立刻重取当前平台。
     *
     * 与 {@link reload} 的区别有三点：**不受冷却限制**（失败没消耗配额，锁 60 秒毫无
     * 意义）；会先把四区置回 loading 让用户看到「在重试」；**重取前先强制校验一次登录态**
     * （`force: true` 绕过 30 秒节流）—— 用户点重试本身就是「不信当前登录态 / 数据」的
     * 明确表达，若失败根因是上游误报的 `needLogin`，这次校验能立刻把结论纠正过来。
     * 校验是 fire-and-forget（不 await、不阻塞重取）；成功后仍按正常口径打点，
     * 这样后续点顶部「刷新」依旧受冷却保护。
     */
    const retry = useCallback(async (): Promise<void> => {
        setState(createLoadingState());
        // 先验登录再重取：强制校验一次并写「回流时间戳」；同一次点击里 loadAccountCards 的
        // 回流闸看到刚写的时间戳会跳过，保证一次点击最多一次 checkLogin（不再双发）。
        forceReverifyLogin(platformRef.current, platformsRef.current, { respectThrottle: false });
        await run(true, platformRef.current);
    }, [run]);

    /**
     * 挂载 / 卸载标记。
     *
     * 严格模式下 effect 会「挂 → 卸 → 挂」跑两遍：`aliveRef` 会被重新置
     * `true`，所以真正挡住重复 setState 的是 `run` 里的 `requestSeqRef`。
     */
    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    /** 平台状态 → ref（订阅回调里要读最新值，但不想因为平台变化重建订阅） */
    useEffect(() => {
        platformRef.current = platform;
    }, [platform]);

    /**
     * 平台变化（含首次挂载）→ 取数。
     *
     * **首次要等 `platformsReady`**：旧 localStorage 里可能还写着 `all`（见上面的
     * `platformsReady` 注释），等登录态就位后由 `syncPlatforms` 直接落到具体平台，
     * 不会先打一轮混排请求再切。
     *
     * 同一个 key 的并发请求会被 `withCache` 的 `inflight` 合并，
     * 所以这里和下面「账号变更」那条重复触发也不会多打一次网络。
     *
     * 顺带对目标平台做一次 **fire-and-forget** 的服务端登录态校验
     * （见 {@link verifyAccountPlatformLogin}）：首次加载与切换平台都走这里。
     * 校验不阻塞取数，失效时由主进程 `markExpired` → `accountsChanged` 刷新 UI。
     */
    useEffect(() => {
        if (!platformsReady) {
            return;
        }
        verifyAccountPlatformLogin(platform, platformsRef.current);
        void run(false, platform);
    }, [platform, platformsReady, run]);

    /** 拉已登录平台 + 订阅账号变更 */
    useEffect(() => {
        void syncPlatforms();
        let unsubscribe: (() => void) | undefined;
        try {
            /**
             * `onAccountsChanged` 在桥未注入时是**同步 throw**（见
             * `shared/platform-auth/renderer` 的约定），所以必须包 try。
             */
            unsubscribe = PlatformAuth.onAccountsChanged(() => {
                clearAccountCardsCache();
                void syncPlatforms();
                void run(true, platformRef.current);
            });
        } catch (error) {
            console.warn("[home-feed] 订阅账号变更失败（首页账号卡片不会自动刷新）", error);
        }
        return () => {
            unsubscribe?.();
        };
    }, [run, syncPlatforms]);

    /**
     * 冷却倒计时：每秒重算一次剩余秒数，归零就自己停表。
     *
     * `cooldownTick` 变化（刷新成功）会让 interval 重起；卸载时清掉。
     */
    useEffect(() => {
        let timer = 0;
        const tick = (): void => {
            const left = computeAccountRefreshCooldown();
            setCooldownLeft(left);
            if (left <= 0 && timer) {
                window.clearInterval(timer);
                timer = 0;
            }
        };
        if (computeAccountRefreshCooldown() > 0) {
            timer = window.setInterval(tick, 1000);
        }
        tick();
        return () => {
            if (timer) {
                window.clearInterval(timer);
            }
        };
    }, [cooldownTick]);

    return {
        state,
        platform,
        setPlatform,
        platforms,
        reload,
        retry,
        refreshing,
        cooldownLeft,
    };
}

