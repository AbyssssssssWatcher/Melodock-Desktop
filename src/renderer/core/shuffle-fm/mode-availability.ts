/**
 * @file renderer/core/shuffle-fm/mode-availability.ts
 * @description
 * 刷歌页「平台模式 / 场景」**在本次刷歌会话内是否真的能取到歌**的进程内记忆。
 *
 * ## 为什么需要它
 *
 * 平台模式 / 场景目录是**静态清单 + 服务端下发**混着用：
 *
 * - 网易云的 42 个场景来自上游静态清单（`SCENE_RCMD` + `submode`），目录本身永远可列；
 * - QQ 的模式 / 场景来自服务端 `guess-you-like/modes`，登录后才有。
 *
 * 但「目录里有」不等于「这一档真能出歌」：接口可能对某个 `submode` 返回 0 首
 * （实测 `SCENE_RCMD+CURE` 有时只回 2 首，某些场景在特定账号下干脆回空）。
 *
 * 之前的实现把「空批次」直接变成 toast「可能未登录」，而用户明明已登录 —— 这是
 * **拿一个不确定的原因冒充结论**。现在改成：
 *
 * 1. 取数层发现「某一档真的取不到歌」时，在这里记一笔；
 * 2. 取数层**立刻回落到默认流**（保证这一批仍有歌可播），而不是把空数组扔给 UI；
 * 3. 目录层读这一笔记忆，把兑现不了的模式 / 场景从菜单里**隐藏**，
 *    并在菜单上给一句中性的说明（绝不写成「未登录」）。
 *
 * 记忆是**会话级**的：退出刷歌 / 重新从电台卡片进入时清空，下次还有机会再试。
 *
 * ## 为什么单独一个文件
 *
 * `fetch.ts` 要写、`platform-modes.ts` 要读，而这两者互相不能 import（`fetch.ts`
 * 依赖真实桥、`platform-modes.ts` 依赖 UI 语义）。抽出一个只依赖类型的零依赖模块，
 * 谁都能引，也不会形成环。
 */

import type { ShuffleFmPlatform } from "./source";

/** 一条「这一档取不到歌」的记录（`platform|mode|scene`） */
type UnavailableKey = string;

/** 「一个可选档位」的最小形状（模式项只有 `mode`，场景项是 `mode + scene`） */
export interface FmSelectionLike {
    mode?: string | null;
    scene?: string | null;
}

/** 本会话内已确认取不到歌的选择（`platform|mode|scene`） */
const unavailableSelections = new Set<UnavailableKey>();

/**
 * 本会话内已确认「整个平台的模式 / 场景能力都不可用」的原因（`platform` → 原因码）。
 *
 * ## 为什么需要比「单个档位」更粗的一层
 *
 * 2026-12-01 真机报障：已登录网易云，切**任何**模式 / 场景都提示「这一档没返回歌曲」。
 * 取证结论是**接口本身没问题**（同一账号在 shell 里 `weapi/v1/radio/get` 带
 * `mode` 全部 `code:200` 且有歌），问题出在应用运行时路径 —— 这种情况下逐个档位
 * 去试、逐个档位藏，用户会反复看到失败提示，菜单也一直是「看起来支持、点了没用」。
 *
 * 所以：**任何一次模式 / 场景取数失败**（空数组 / 抛错）都视为该平台的模式能力
 * 在当前会话不可兑现 —— 整组隐藏，只保留「默认」，并给一句中性说明。
 * 记忆是会话级的，退出刷歌 / 重新从电台卡片进入会清空，下次还有机会再试。
 *
 * 原因码只用于日志（不含任何凭证 / 用户数据）。
 */
const unavailableCatalogs = new Map<string, string>();

/**
 * 「这一档没歌、已回落默认流」的中性提示（`platform` → 文案，一次性消费）。
 *
 * 与「取不到歌」的标记分开存：标记是**给菜单看**的（隐藏兑现不了的档位），
 * 提示是**给用户看**的（本次换批仍成功了，只是没按他选的那档来）。
 * 只用中性表述 —— 不写「未登录」、不写「平台坏了」，那些都是拿猜测冒充结论。
 */
const fallbackNotices = new Map<string, string>();

/**
 * 记一条「已从这一档回落到默认流」的中性提示（同平台覆盖，会话级）。
 *
 * @param platform 平台
 * @param notice 用户可见的中性文案（不得包含未登录 / 平台故障之类的推断）
 */
export function setFmFallbackNotice(platform: ShuffleFmPlatform, notice: string): void {
    const text = typeof notice === "string" ? notice.trim() : "";
    if (!text) {
        return;
    }
    fallbackNotices.set(platform, text);
}

/**
 * 取走并清空某平台的中性回落提示（UI 换批完成后调用一次）。
 *
 * 一次性消费：同一次失败不会在后续每次续批里反复弹。
 *
 * @param platform 平台
 * @returns 提示文案；没有时 `null`
 */
export function consumeFmFallbackNotice(platform: ShuffleFmPlatform): string | null {
    const notice = fallbackNotices.get(platform) ?? null;
    if (notice !== null) {
        fallbackNotices.delete(platform);
    }
    return notice;
}

/**
 * 生成选择键（纯函数，单测直接打）。
 *
 * 空 `mode` / 空 `scene` 各自归一成空串，所以「默认流」的键是 `wy||`，
 * 它永远不会被标记 —— 默认流取不到歌是另一回事（真没登录 / 断网），
 * 由 `controller.ts` 的 toast 统一处理。
 *
 * @param platform 平台
 * @param mode 模式（可能为空）
 * @param scene 场景 / 池 id（可能为空）
 * @returns 稳定的选择键
 */
export function fmSelectionKey(
    platform: ShuffleFmPlatform,
    mode?: string | null,
    scene?: string | null,
): UnavailableKey {
    const safeMode = typeof mode === "string" ? mode.trim() : "";
    const safeScene = typeof scene === "string" ? scene.trim() : "";
    return `${platform}|${safeMode}|${safeScene}`;
}

/**
 * 记一笔「这一档取不到歌」。
 *
 * @param platform 平台
 * @param mode 模式（可能为空）
 * @param scene 场景 / 池 id（可能为空）
 */
export function markFmSelectionUnavailable(
    platform: ShuffleFmPlatform,
    mode?: string | null,
    scene?: string | null,
): void {
    const key = fmSelectionKey(platform, mode, scene);
    if (key.endsWith("||")) {
        // 默认流不记：它取不到歌是「真没数据」，不该影响目录展示
        return;
    }
    unavailableSelections.add(key);
}

/**
 * 判断某一档是否已被记为「取不到歌」（纯查询）。
 *
 * @param platform 平台
 * @param mode 模式（可能为空）
 * @param scene 场景 / 池 id（可能为空）
 * @returns 是否不可用
 */
export function isFmSelectionUnavailable(
    platform: ShuffleFmPlatform,
    mode?: string | null,
    scene?: string | null,
): boolean {
    return unavailableSelections.has(fmSelectionKey(platform, mode, scene));
}

/**
 * 判断某平台的**全部**模式 / 场景是否都不可用（目录层据此隐藏整个分组）。
 *
 * @param platform 平台
 * @param selections 该平台目录里的全部选择（模式项用 `{mode}`，场景项用 `{mode, scene}`）
 * @returns `true` = 一个都兑现不了（调用方只留「默认」）
 */
export function isFmCatalogExhausted(
    platform: ShuffleFmPlatform,
    selections: ReadonlyArray<{ mode?: string | null; scene?: string | null }>,
): boolean {
    if (selections.length === 0) {
        return false;
    }
    return selections.every((item) => isFmSelectionUnavailable(platform, item.mode, item.scene));
}

/**
 * 记一笔「该平台的模式 / 场景整体不可用」（整组隐藏，只留「默认」）。
 *
 * @param platform 平台
 * @param reason 原因码（只进日志，用于区分「接口空」/「抛错」/「默认流也空」）
 */
export function markFmCatalogUnavailable(platform: ShuffleFmPlatform, reason: string): void {
    unavailableCatalogs.set(platform, reason);
}

/**
 * 查询某平台模式 / 场景是否已在本次会话内被判定为整体不可用。
 *
 * @param platform 平台
 * @returns 是否隐藏整组
 */
export function isFmCatalogUnavailable(platform: ShuffleFmPlatform): boolean {
    return unavailableCatalogs.has(platform);
}

/**
 * 取某平台被隐藏的原因码（没有时为 `""`，供日志使用）。
 *
 * @param platform 平台
 * @returns 原因码
 */
export function getFmCatalogUnavailableReason(platform: ShuffleFmPlatform): string {
    return unavailableCatalogs.get(platform) ?? "";
}

/**
 * 清掉记忆。
 *
 * - 不传 `platform`：全清（退出刷歌时用）；
 * - 传 `platform`：只清该平台（重新从电台卡片进入时用，给它一次重新证明的机会）。
 *
 * @param platform 平台（可选）
 */
export function resetFmSelectionAvailability(platform?: ShuffleFmPlatform): void {
    if (!platform) {
        unavailableSelections.clear();
        unavailableCatalogs.clear();
        fallbackNotices.clear();
        return;
    }
    const prefix = `${platform}|`;
    for (const key of [...unavailableSelections]) {
        if (key.startsWith(prefix)) {
            unavailableSelections.delete(key);
        }
    }
    unavailableCatalogs.delete(platform);
    fallbackNotices.delete(platform);
}