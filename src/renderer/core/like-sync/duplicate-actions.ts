/**
 * @file renderer/core/like-sync/duplicate-actions.ts
 * @description
 * 「清理重复项」弹窗里**两种删除语义的分流器**（编排层，写库动作在依赖里）。
 *
 * ## 为什么必须有这条分界线（产品口径，别合并）
 *
 * 弹窗每行有两个按钮，它们的**副作用范围完全不同**：
 *
 * | 按钮 | `mode` | 走哪个 API | 平台会发生什么 |
 * | --- | --- | --- | --- |
 * | 🗑 垃圾桶 | `"local"` | `MusicSheet.frontend.removeMusicFromSheet` | **什么都不发生** |
 * | ♥️ 心 | `"unfavorite"` | `MusicSheet.frontend.removeMusicFromFavorite`（`notify: true`） | 取消该歌在**自身平台**账号里的收藏 |
 *
 * 「重复」不是「用户不喜欢这首歌」：同一首歌的另一条（或被保留的那条）还在「我喜欢」里，
 * 平台侧真的把它删掉才是数据事故（尤其跨平台重复：删 wy 那条会取消 wy 收藏）。
 * 所以垃圾桶**必须**只动本地 —— 这是用户明确要求的语义。
 *
 * ## ⚠️ 不要用 `resolveRemoveMusicTarget` 来分流
 *
 * `MusicSheetlikeView/sheet-exists.ts` 的 `resolveRemoveMusicTarget(favoriteId)` 返回
 * `"favorite"`，语义是「批量删除时『我喜欢』要走带平台同步的那条路」。
 * 本文件恰好相反：同一张歌单里，**用户按哪个按钮**决定走哪条路，
 * 与歌单 id 无关。把它拿来分流会让垃圾桶触发平台取消收藏。
 *
 * ## 永不抛异常
 *
 * 调用点是弹窗里的按钮 `onClick`；抛出去就是一条没人接的 unhandled rejection。
 * 所有异常收敛成 `{ ok: false }`，由 UI 决定怎么提示。
 */

/**
 * 删除语义。
 *
 * - `"local"`：只删本地「我喜欢」里的这一条（**不碰平台**）；
 * - `"unfavorite"`：取消喜欢 —— 本地删除 + fire-and-forget 同步取消平台收藏（带 `notify`）。
 */
export type LikedDuplicateRemoveMode = "local" | "unfavorite";

/**
 * 编排层依赖（单测注入；默认实现见 {@link createDefaultLikedDuplicateRemoveDeps}）。
 */
export interface ILikedDuplicateRemoveDeps {
    /**
     * 只删本地。
     *
     * 实现方**必须**用 `removeMusicFromSheet(songs, sheetId)` —— 它只改本地列表与内存态，
     * **不会**同步到平台（见 `frontend/index.old.ts` 的 `removeMusicFromSheet`）。
     */
    removeLocally: (songs: IMusic.IMusicItem[], sheetId: string) => Promise<void>;
    /**
     * 取消喜欢（本地 + 平台账号）。
     *
     * 实现方**必须**用 `removeMusicFromFavorite`，并且传 `{ notify: true }`：
     * 平台同步是 fire-and-forget 的，不提示用户根本不知道平台侧成功还是失败。
     */
    removeFavorite: (songs: IMusic.IMusicItem[]) => Promise<void>;
}

/** 一次删除的结果 */
export interface ILikedDuplicateRemoveResult {
    /** 是否成功（依赖抛异常 / 违约时为 `false`） */
    ok: boolean;
    /** 本次使用的语义（原样回传，便于 UI 决定提示文案） */
    mode: LikedDuplicateRemoveMode;
    /** 实际提交给删除 API 的条数（空输入时为 0，且**不会**调用任何依赖） */
    removed: number;
}

/**
 * 按语义删除一组重复条目。
 *
 * @param mode 语义（`"local"` = 只删本地；`"unfavorite"` = 取消喜欢 + 平台同步）
 * @param songs 要删除的条目（空 / 脏值会被过滤）
 * @param sheetId 歌单 id（`"local"` 语义才用得上；「我喜欢」传 `defaultSheet.id`）
 * @param deps 依赖（单测注入；默认走 `MusicSheet.frontend`）
 * @returns 结果（**永不抛异常**）
 */
export async function runLikedDuplicateRemove(
    mode: LikedDuplicateRemoveMode,
    songs: readonly IMusic.IMusicItem[] | null | undefined,
    sheetId: string,
    deps: ILikedDuplicateRemoveDeps = getDefaultLikedDuplicateRemoveDeps(),
): Promise<ILikedDuplicateRemoveResult> {
    const list = (songs ?? []).filter((song): song is IMusic.IMusicItem => Boolean(song));

    if (list.length === 0) {
        // 空输入：不调用任何依赖（免得发出「删 0 首」的无效请求）
        return { ok: true, mode, removed: 0 };
    }

    try {
        if (mode === "unfavorite") {
            await deps.removeFavorite(list);
        } else {
            await deps.removeLocally(list, sheetId);
        }
        return { ok: true, mode, removed: list.length };
    } catch {
        return { ok: false, mode, removed: 0 };
    }
}

/**
 * 造默认依赖（**惰性 require**：`@renderer/core/music-sheet` 在模块顶层就摸 Dexie / `window`，
 * 在 `node:test` 里加载会直接炸）。
 *
 * @returns 生产依赖
 */
export function createDefaultLikedDuplicateRemoveDeps(): ILikedDuplicateRemoveDeps {
    return {
        removeLocally: async (songs: IMusic.IMusicItem[], sheetId: string): Promise<void> => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const MusicSheet = require("@renderer/core/music-sheet")
                .default as typeof import("@renderer/core/music-sheet").default;
            // 只删本地：这条 API 内部没有任何平台调用（见文件头表格）
            await MusicSheet.frontend.removeMusicFromSheet(songs, sheetId);
        },
        removeFavorite: async (songs: IMusic.IMusicItem[]): Promise<void> => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const MusicSheet = require("@renderer/core/music-sheet")
                .default as typeof import("@renderer/core/music-sheet").default;
            /**
             * `notify: true`：这是**用户主动点♥️**的一次明确操作，平台同步结果必须可见
             * （「未登录 XX，未同步」/「同步失败」这类提示只在 `notify` 为真时弹）。
             */
            await MusicSheet.frontend.removeMusicFromFavorite(songs, { notify: true });
        },
    };
}

/** 默认依赖缓存（惰性构造一次；单测不会走到这里） */
let defaultDepsCache: ILikedDuplicateRemoveDeps | null = null;

/**
 * 取默认依赖。
 *
 * @returns 默认依赖
 */
export function getDefaultLikedDuplicateRemoveDeps(): ILikedDuplicateRemoveDeps {
    if (!defaultDepsCache) {
        defaultDepsCache = createDefaultLikedDuplicateRemoveDeps();
    }
    return defaultDepsCache;
}