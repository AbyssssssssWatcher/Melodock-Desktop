/**
 * @file src/renderer/utils/platform-account.ts
 * @description
 * 平台账号的**纯展示逻辑**收口：排序、筛选、取名、倒计时文案。
 *
 * 为什么单独抽一层而不是写在组件里：
 * 1. `BrandMenu`（左上角下拉）和 `PlatformAuth`（扫码弹窗）都要判断「哪些账号算已登录」
 *    「平台按什么顺序排」，散在组件里迟早两边不一致；
 * 2. 这里的函数**不碰 `PlatformAuth` 桥、不碰 React**，所以能直接单测
 *    （见 `__tests__/platform-account.test.ts`）。主进程侧桥在未注入的环境下
 *    import 就会炸，把纯逻辑隔开才能测。
 */

import { getPlatformName } from "@/common/platform-meta";

/**
 * 登录入口的**固定展示顺序**。
 *
 * `getCapabilities()` 返回的顺序由主进程 `Map` 的插入顺序决定，
 * 哪天 provider 注册顺序调了，UI 就会莫名其妙换位置。这里按
 * 「网易云 → QQ音乐 → 酷狗」这个国内用户的习惯顺序显式排。
 *
 * 不在表里的平台（比如以后加的 `kw`）排在最后，保持相对顺序不变。
 */
export const PLATFORM_LOGIN_ORDER: readonly OnlinePlatform[] = Object.freeze([
    "wy",
    "tx",
    "kg",
] as OnlinePlatform[]);

/** 可登录平台信息（与主进程 `ICapabilities.loginablePlatforms` 的元素结构一致） */
export interface ILoginablePlatformInfo {
    platform: OnlinePlatform;
    displayName: string;
    verified: boolean;
    /** 这个平台的扫码通道（只有一个通道时主进程不下发，UI 不画选择器） */
    methods?: Array<{ id: string; label: string; note?: string }>;
}

/**
 * 「MeloDock 自己」这条伪平台在配置里的 key。
 *
 * 左上角下拉现在把 MeloDock 也当成一个平台账号列出来（排第一），
 * 用户点它等于「用内置身份」。但配置项 `normal.brandAccountPlatform` 的
 * 老值是 `""`（= 从没选过），不能把两者混成一个值 —— 否则「没选过」和
 * 「主动选了 MeloDock」就分不开了。
 *
 * 用带下划线的写法是为了不可能跟真实平台 key（`wy` / `tx` / `kg` …）撞上。
 */
export const MELO_BRAND_PLATFORM = "__melo__" as const;

/**
 * 判断配置值是否指向内置的 MeloDock 身份。
 *
 * 注意 `""`（没选过）**也算** MeloDock —— 界面表现上两者完全一样，
 * 都是「渐变 logo / 自定义头像 + MeloDock」。差别只在配置语义（见
 * `MELO_BRAND_PLATFORM` 的注释）。
 *
 * @param platform 配置里存着的值
 * @returns 是否应该按 MeloDock 展示
 */
export function isMeloBrandSelection(platform?: string | null): boolean {
    return !platform || platform === MELO_BRAND_PLATFORM;
}

/** 账号在 UI 上的三种状态（与 `IAccount.IPlatformAccount.status` 同构） */
export type PlatformAccountStatus = IAccount.IPlatformAccount["status"];

/**
 * 按固定顺序排序可登录平台。
 *
 * @param list 主进程返回的 `loginablePlatforms`（允许 `null` / `undefined`，脏数据不崩）
 * @param order 期望顺序，默认 {@link PLATFORM_LOGIN_ORDER}
 * @returns **新数组**，不修改入参
 */
export function sortLoginablePlatforms(
    list: readonly ILoginablePlatformInfo[] | null | undefined,
    order: readonly OnlinePlatform[] = PLATFORM_LOGIN_ORDER,
): ILoginablePlatformInfo[] {
    if (!Array.isArray(list)) {
        return [];
    }

    /** 权重：命中固定顺序的用下标，没命中的统一排到后面 */
    const weightOf = (platform: OnlinePlatform): number => {
        const index = order.indexOf(platform);
        return index === -1 ? order.length : index;
    };

    return list
        .filter((item): item is ILoginablePlatformInfo => Boolean(item?.platform))
        // `sort` 在 V8 上稳定：权重相同时保留主进程给的相对顺序
        .sort((prev, curr) => weightOf(prev.platform) - weightOf(curr.platform));
}

/**
 * 账号是否「可用」（凭证有效、能代表用户身份）。
 *
 * `expired` **不算**可用：它的昵称和头像可能还在，但日推/收藏都会鉴权失败，
 * 拿它当左上角身份展示会误导用户。
 *
 * @param account 账号（允许空）
 * @returns 是否可用
 */
export function isAccountUsable(account?: IAccount.IPlatformAccount | null): boolean {
    return account?.status === "loggedIn";
}

/**
 * 挑出下拉里要展示的账号。
 *
 * 规则：
 * - `guest`（从未登录 / 凭证已被清）**不展示**，下拉里只留「添加账号」；
 * - `loggedIn` 与 `expired` 都展示 —— `expired` 要能让用户看到「这个平台登录过期了」
 *   并从原地重新扫码，藏起来的话用户只会以为「我明明登录过」；
 * - 按 {@link PLATFORM_LOGIN_ORDER} 排序。
 *
 * @param accounts 主进程返回的全部账号
 * @returns 新的、排好序的账号数组
 */
export function pickAccountsForMenu(
    accounts: readonly IAccount.IPlatformAccount[] | null | undefined,
): IAccount.IPlatformAccount[] {
    if (!Array.isArray(accounts)) {
        return [];
    }

    return accounts
        .filter((account) => Boolean(account?.platform) && account.status !== "guest")
        .sort(
            (prev, curr) =>
                platformWeight(prev.platform) - platformWeight(curr.platform),
        );
}

/**
 * 取平台在固定顺序里的权重（不在表里 → 排最后）。
 *
 * @param platform 平台 key
 * @returns 权重
 */
function platformWeight(platform: OnlinePlatform): number {
    const index = PLATFORM_LOGIN_ORDER.indexOf(platform);
    return index === -1 ? PLATFORM_LOGIN_ORDER.length : index;
}

/**
 * 找出「当前用于左上角展示」的账号。
 *
 * @param accounts 全部账号
 * @param platform 配置里存着的值（`""` / `MELO_BRAND_PLATFORM` / 平台 key）
 * @returns 命中且**可用**的账号；否则 `undefined`（调用方按 MeloDock 展示）
 */
export function findBrandAccount(
    accounts: readonly IAccount.IPlatformAccount[] | null | undefined,
    platform: string,
): IAccount.IPlatformAccount | undefined {
    // `""`（没选过）与 `"__melo__"`（选了内置身份）都指向 MeloDock，不是真账号
    if (isMeloBrandSelection(platform) || !platform || !Array.isArray(accounts)) {
        return undefined;
    }

    const matched = accounts.find((account) => account?.platform === platform);
    return isAccountUsable(matched) ? matched : undefined;
}

/**
 * 账号展示名。
 *
 * 昵称拿不到时退回「{平台名}账号」而不是空字符串 —— 左上角只显示一个空头像
 * 比显示「网易云账号」更像 bug。
 *
 * @param account 账号（允许空）
 * @returns 展示名
 */
export function resolveAccountName(account?: IAccount.IPlatformAccount | null): string {
    const nickname = account?.nickname?.trim();
    if (nickname) {
        return nickname;
    }
    if (!account?.platform) {
        return "未命名账号";
    }
    return `${getPlatformName(account.platform)}账号`;
}

/**
 * 二维码剩余有效期文案。
 *
 * @param remainingMs 剩余毫秒（`expiresAt - now`）
 * @returns 如 `2 分 13 秒` / `45 秒`；已过期返回空串（调用方自己切「已失效」文案）
 */
export function formatQrExpiry(remainingMs: number): string {
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
        return "";
    }

    const totalSeconds = Math.ceil(remainingMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    if (minutes <= 0) {
        return `${seconds} 秒`;
    }

    return `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒`;
}
