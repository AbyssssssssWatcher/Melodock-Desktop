/**
 * @file components/MusicSheetlikeView/batch-unlike.ts
 * @description
 * 「批量取消喜欢」（「我喜欢」页多选 → 删除）的**决策与执行**纯逻辑。
 *
 * ## 为什么单独抽出来
 *
 * 这条批量入口有两个**真实分叉**，都必须单测锁住：
 *
 * | 用户选的按钮 | 走哪个本地 API | 会不会写平台账号 |
 * | --- | --- | --- |
 * | 确认取消**并同步到平台** | `removeMusicFromFavorite`（先写本地、成功后再 fire-and-forget 写平台） | **会** |
 * | 确认取消**仅本地生效** | `removeMusicFromSheet`（纯本地） | **不会**（一个请求都不发） |
 * | 取消 | —— | 不会，且不删任何东西 |
 *
 * 两个入口不是「同一个函数换一句文案」：`removeMusicFromFavorite` 内部会在本地写库成功后
 * 调 `syncFavoriteBatchToPlatform(items, false)`，而 `removeMusicFromSheet` 只动 IndexedDB。
 * 这里把两者作为**两个注入依赖**（{@link IBatchUnlikeDeps}）传进来，调用方给的是两个
 * 名字明确的函数，单测可以断言「选了仅本地 → 平台那条函数一次都没被调用」。
 *
 * ## 闸门（取消方向的批量上限）
 *
 * 平台写入有既有的「单批最多 200 首」（`MAX_PLATFORM_UNSYNC_BATCH`，见
 * `@renderer/core/like-sync`），**超过时平台同步整批跳过**：
 * `syncFavoriteBatchToPlatform` 在超过上限时直接 `return`，本地仍然照删 ——
 * 也就是说「点同步按钮」实际只会得到「本地删了、平台没动」。
 *
 * 这种「点了才发现没同步」的体验必须提前告知，所以：
 * 1. {@link resolveBatchUnlikePlan} 在**弹窗渲染前**就把结论算出来（`overLimit` / `platformSync`）；
 * 2. 弹窗据此**禁用**「确认取消并同步到平台」并显示上限提示（见
 *    `components/BatchUnlikeConfirm`），逼用户显式改选「仅本地生效」或分批操作；
 * 3. {@link runBatchUnlike} 里再兜一道：闸门触发时 `sync` 分支**什么都不做**并返回
 *    `skipped: "over_limit"`，防止有人绕过 UI 直接调用。
 *
 * ## 取消失败不回滚本地
 *
 * 本地删除（`removeMusicFromSheet` 那一步）成功后，平台写失败**不影响**已删的本地条目 ——
 * 这是 `removeMusicFromFavorite` 的既有契约（`syncFavoriteToPlatform` 是 fire-and-forget）。
 * 本模块不 `await` 平台结果，也绝不会因为平台失败去「把歌加回来」。
 */

import { MAX_PLATFORM_UNSYNC_BATCH } from "@renderer/core/like-sync";

/**
 * 「批量取消喜欢」时，一次最多同步多少首到平台账号（取消方向）。
 *
 * 直接引用既有常量，**不要在这里写 200**：闸门的真源在
 * `@renderer/core/like-sync`，两边各写一份迟早分叉。
 */
export const BATCH_UNLIKE_PLATFORM_LIMIT = MAX_PLATFORM_UNSYNC_BATCH;

/** 用户在确认弹窗里点的是哪一颗按钮 */
export type BatchUnlikeChoice = "sync" | "local" | "cancel";

/** 实际执行的落点：`favorite` = 会写平台的那条；`sheet` = 纯本地；`none` = 什么都没做 */
export type BatchUnlikeTarget = "favorite" | "sheet" | "none";

/** 没执行的原因（全部是「预期内的跳过」，不是错误） */
export type BatchUnlikeSkipReason = "cancel" | "empty" | "over_limit";

/** 弹窗渲染前就该算好的结论 */
export interface IBatchUnlikePlan {
    /** 本次要取消多少首 */
    count: number;
    /** 取消方向的平台批量上限 */
    limit: number;
    /**
     * 选「同步到平台」时，平台写请求**会不会真的发出去**。
     *
     * `false` 只有一种情况：超过了 {@link IBatchUnlikePlan.limit} —— 既有实现会整批跳过。
     */
    platformSync: boolean;
    /** 闸门是否触发（UI 据此提前提示 + 禁用「同步」按钮） */
    overLimit: boolean;
}

/** 执行结果 */
export interface IBatchUnlikeResult {
    /** 是否真的执行了删除（`cancel` / `empty` / `over_limit` 都是 `false`） */
    executed: boolean;
    /** 落点：`favorite` / `sheet` / `none` */
    target: BatchUnlikeTarget;
    /** 跳过原因；正常执行时为 `null` */
    skipped: BatchUnlikeSkipReason | null;
}

/**
 * 两条**真正不同**的删除链路（由调用方注入，便于单测断言）。
 *
 * ⚠️ 不要把两者做成同一个函数加一个布尔参数：调用点一眼看不出差别，
 * 而「仅本地」这个分支一旦悄悄走到平台写入就是不可逆的数据事故。
 */
export interface IBatchUnlikeDeps {
    /**
     * 链路 A（会写平台账号）：取消喜欢 = 先删本地，成功后再同步取消平台收藏。
     *
     * 对应 `MusicSheet.frontend.removeMusicFromFavorite(songs)`。
     */
    removeFromFavorite: (songs: IMusic.IMusicItem[]) => Promise<unknown>;
    /**
     * 链路 B（纯本地，**绝不发平台请求**）：只从本地歌单里删掉这些歌。
     *
     * 对应 `MusicSheet.frontend.removeMusicFromSheet(songs, sheetId)`。
     */
    removeLocal: (songs: IMusic.IMusicItem[], sheetId: string) => Promise<unknown>;
}

/**
 * 弹窗渲染前算出「同步那条能不能真的同步」。
 *
 * @param count 选中的歌曲数
 * @returns 计划（见 {@link IBatchUnlikePlan}）
 */
export function resolveBatchUnlikePlan(count: number): IBatchUnlikePlan {
    const safeCount =
        typeof count === "number" && Number.isFinite(count) && count > 0
            ? Math.floor(count)
            : 0;
    const overLimit = safeCount > BATCH_UNLIKE_PLATFORM_LIMIT;
    return {
        count: safeCount,
        limit: BATCH_UNLIKE_PLATFORM_LIMIT,
        // 现有实现：超限时 `syncFavoriteBatchToPlatform` 整批 return（本地照删、平台不动）
        platformSync: safeCount > 0 && !overLimit,
        overLimit,
    };
}

/**
 * 按用户选的按钮执行取消。
 *
 * 三个分支互相独立、各自只调一条链路：
 * - `sync` → {@link IBatchUnlikeDeps.removeFromFavorite}（会写平台）；
 * - `local` → {@link IBatchUnlikeDeps.removeLocal}（纯本地）；
 * - `cancel` → 什么都不做。
 *
 * 闸门触发（`plan.overLimit`）时 `sync` 分支**不执行**并返回 `skipped: "over_limit"`：
 * 因为真正下发到平台的那一步会整批跳过，执行它只会给用户「已同步」的错觉。
 *
 * @param choice 用户的选择
 * @param songs 要取消的歌曲（调用方保证是当前选中集）
 * @param sheetId 本地歌单 id（「我喜欢」的 `FAVORITE_SHEET_ID`）
 * @param deps 两条链路
 * @param plan 提前算好的计划（缺省就地计算）
 * @returns 执行结果（**不吞异常**：本地写失败原样抛给调用方决定怎么提示）
 */
export async function runBatchUnlike(
    choice: BatchUnlikeChoice,
    songs: IMusic.IMusicItem[],
    sheetId: string,
    deps: IBatchUnlikeDeps,
    plan: IBatchUnlikePlan = resolveBatchUnlikePlan(songs?.length ?? 0),
): Promise<IBatchUnlikeResult> {
    const list = Array.isArray(songs) ? songs : [];

    if (choice === "cancel") {
        return { executed: false, target: "none", skipped: "cancel" };
    }

    if (list.length === 0) {
        return { executed: false, target: "none", skipped: "empty" };
    }

    if (choice === "sync") {
        if (!plan.platformSync) {
            // 闸门触发：既不动平台，也不动本地（弹窗已提前告知并禁用该按钮）
            return { executed: false, target: "none", skipped: "over_limit" };
        }
        await deps.removeFromFavorite(list);
        return { executed: true, target: "favorite", skipped: null };
    }

    // 只剩 "local"：纯本地删除，绝不碰平台账号
    if (!sheetId) {
        return { executed: false, target: "none", skipped: "empty" };
    }
    await deps.removeLocal(list, sheetId);
    return { executed: true, target: "sheet", skipped: null };
}