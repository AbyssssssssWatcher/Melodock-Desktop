import Store from "@/common/store";
import * as backend from "../backend";
import defaultSheet from "../common/default-sheet";
import { syncFavoriteBatchToPlatform } from "@renderer/core/like-sync";
import { useEffect, useRef, useState } from "react";
import { RequestStateCode, localPluginName } from "@/common/constant";
import { toMediaBase } from "@/common/media-util";

const musicSheetsStore = new Store<IMusic.IDBMusicSheetItem[]>([]);
const starredSheetsStore = new Store<IMedia.IMediaBase[]>([]);

export const useAllSheets = musicSheetsStore.useValue;
export const useAllStarredSheets = starredSheetsStore.useValue;

export const getAllSheets = musicSheetsStore.getValue;

/** 更新默认歌单变化 */
const refreshFavCbs = new Set<() => void>();
function refreshFavoriteState() {
    refreshFavCbs.forEach((cb) => cb?.());
}

/**
 * 初始化
 */
export async function setupMusicSheets() {
    const [musicSheets, starredSheets] = await Promise.all([
        backend.queryAllSheets(),
        backend.queryAllStarredSheets(),
    ]);
    musicSheetsStore.setValue(musicSheets);
    starredSheetsStore.setValue(starredSheets);
}

/**
 * 新建歌单
 * @param sheetName 歌单名
 * @returns 新建的歌单信息
 */
export async function addSheet(sheetName: string) {
    try {
        const newSheetDetail = await backend.addSheet(sheetName);
        musicSheetsStore.setValue(backend.getAllSheets());
        return newSheetDetail;
    } catch {}
}

/**
 * 更新歌单信息
 * @param sheetId 歌单ID
 * @param newData 最新的歌单信息
 * @returns
 */
export async function updateSheet(
    sheetId: string,
    newData: Partial<IMusic.IMusicSheetItem>,
) {
    try {
        await backend.updateSheet(sheetId, newData);
        musicSheetsStore.setValue(backend.getAllSheets());
        /**
         * 同步刷新"当前打开的这个歌单"的详情。
         *
         * 列表（侧栏）走 musicSheetsStore 会立刻更新，但正在看的歌单页
         * 用的是 useMusicSheet 自己订阅的一份数据 —— 只更新列表的话，
         * 页面内的封面要切走再切回来才变。
         */
        await refetchSheetDetail(sheetId);
    } catch {}
}

/**
 * 更新歌单中的歌曲顺序
 * @param sheetId
 * @param musicList
 */
export async function updateSheetMusicOrder(
    sheetId: string,
    musicList: IMusic.IMusicItem[],
) {
    try {
        const targetSheet = musicSheetsStore
            .getValue()
            .find((it) => it.id === sheetId);
        updateSheetDetail({
            ...targetSheet,
            musicList,
        });
        await backend.updateSheet(sheetId, {
            musicList: musicList.map(toMediaBase) as any,
        });
        musicSheetsStore.setValue(backend.getAllSheets());
    } catch {}
}

/**
 * 移除歌单
 * @param sheetId 歌单ID
 * @returns 删除后的ID
 */
export async function removeSheet(sheetId: string) {
    try {
        await backend.removeSheet(sheetId);
        musicSheetsStore.setValue(backend.getAllSheets());
    } catch {}
}

/**
 * 清空所有音乐
 * @param sheetId 歌单ID
 * @returns 删除后的ID
 */
export async function clearSheet(sheetId: string) {
    try {
        await backend.clearSheet(sheetId);
        musicSheetsStore.setValue(backend.getAllSheets());
        refetchSheetDetail(sheetId);
    } catch {}
}

/**
 * 收藏歌单
 * @param sheet
 */
export async function starMusicSheet(sheet: IMedia.IMediaBase) {
    await backend.starMusicSheet(sheet);
    starredSheetsStore.setValue(backend.getAllStarredSheets());
}

/**
 * 取消收藏歌单
 * @param sheet
 */
export async function unstarMusicSheet(sheet: IMedia.IMediaBase) {
    await backend.unstarMusicSheet(sheet);
    starredSheetsStore.setValue(backend.getAllStarredSheets());
}

/**
 * 收藏歌单排序
 */
export async function setStarredMusicSheets(sheets: IMedia.IMediaBase[]) {
    await backend.setStarredMusicSheets(sheets);
    starredSheetsStore.setValue(backend.getAllStarredSheets());
}

/**************************** 歌曲相关方法 ************************/

/**
 * 添加歌曲到歌单
 * @param musicItems
 * @param sheetId
 * @returns
 */
export async function addMusicToSheet(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    sheetId: string,
) {
    const start = Date.now();
    await backend.addMusicToSheet(musicItems, sheetId);
    console.log("添加音乐", Date.now() - start, "ms");

    musicSheetsStore.setValue(backend.getAllSheets());
    if (sheetId === defaultSheet.id) {
    // 更新默认列表的状态
        refreshFavoriteState();
    }
    refetchSheetDetail(sheetId);
}

/**
 * 「喜欢」写库时的附加选项。
 *
 * 目前只有一个字段：**要不要为「同步到平台账号」的结果弹提示**。
 *
 * 默认 `false`（静默同步）—— 因为 `addMusicToFavorite` / `removeMusicFromFavorite`
 * 的调用点不止「用户点♥️」：Folia 的收藏命令、备份恢复、批量收藏都会走这里，
 * 那些场景一提示就是弹一堆 toast。**只有 `MusicFavorite` 组件**（用户真的点了♥️）
 * 才传 `notify: true`。
 */
export interface IFavoriteMusicOptions {
    /** 是否对「同步到平台账号」的成功 / 失败给出轻提示 */
    notify?: boolean;
}

/**
 * 把收藏动作同步到**歌曲自身平台**的「我喜欢」（fire-and-forget）。
 *
 * 三条硬约束：
 * 1. **不 await**：写库已经成功，同步是赠品，不能因为它让 UI 卡住；
 * 2. **失败了不回滚本地收藏**：本地才是用户的真实意图，平台只是镜像；
 * 3. **平台不在 `wy` / `tx` / `kg` 时静默跳过**（判断在 `like-sync` 里，这里不重复）。
 *
 * @param musicItems 刚被收藏 / 取消收藏的歌曲（单首或多首）
 * @param liked `true` = 加收藏；`false` = 取消收藏
 * @param options 附加选项（是否提示）
 */
function syncFavoriteToPlatform(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    liked: boolean,
    options?: IFavoriteMusicOptions,
): void {
    const list = Array.isArray(musicItems) ? musicItems : [musicItems];
    syncFavoriteBatchToPlatform(list, liked, { notify: options?.notify === true });
}

/**
 * 添加到默认歌单（「我喜欢」）。
 *
 * 写库成功后，再把这批歌同步到**各自平台**账号的「我喜欢」——
 * 顺序不能反：本地写失败时不该动平台账号。
 *
 * @param musicItems 要收藏的歌曲
 * @param options 附加选项（`notify` = 是否提示同步结果）
 */
export async function addMusicToFavorite(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    options?: IFavoriteMusicOptions,
) {
    const result = await addMusicToSheet(musicItems, defaultSheet.id);
    syncFavoriteToPlatform(musicItems, true, options);
    return result;
}

/**
 * 从歌单内移除歌曲
 * @param musicItems 要移除的歌曲
 * @param sheetId 歌单ID
 * @returns
 */
export async function removeMusicFromSheet(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    sheetId: string,
) {
    const start = Date.now();
    await backend.removeMusicFromSheet(musicItems, sheetId);
    console.log("删除音乐", Date.now() - start, "ms");

    musicSheetsStore.setValue(backend.getAllSheets());
    if (sheetId === defaultSheet.id) {
    // 更新默认列表的状态
        refreshFavoriteState();
    }
    refetchSheetDetail(sheetId);
}

/**
 * 从默认歌单中移除（取消「我喜欢」）。
 *
 * 与 {@link addMusicToFavorite} 对称：**先**删本地，成功之后再取消平台账号里的收藏。
 *
 * @param musicItems 要取消收藏的歌曲
 * @param options 附加选项（`notify` = 是否提示同步结果）
 */
export async function removeMusicFromFavorite(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    options?: IFavoriteMusicOptions,
) {
    const result = await removeMusicFromSheet(musicItems, defaultSheet.id);
    syncFavoriteToPlatform(musicItems, false, options);
    return result;
}

/** 是否是我喜欢的歌单 */
export function isFavoriteMusic(musicItem: IMusic.IMusicItem) {
    return backend.isFavoriteMusic(musicItem);
}

/** hook 某首歌曲是否被标记成喜欢 */
export function useMusicIsFavorite(musicItem: IMusic.IMusicItem) {
    const [isFav, setIsFav] = useState(backend.isFavoriteMusic(musicItem));

    useEffect(() => {
        const cb = () => {
            setIsFav(backend.isFavoriteMusic(musicItem));
        };
        cb();
        refreshFavCbs.add(cb);
        return () => {
            refreshFavCbs.delete(cb);
        };
    }, [musicItem]);

    return isFav;
}

const updateSheetDetailCallbacks: Map<
    string,
    Set<(newSheet: IMusic.IMusicSheetItem) => void>
> = new Map();

function updateSheetDetail(newSheet: IMusic.IMusicSheetItem) {
    updateSheetDetailCallbacks.get(newSheet?.id)?.forEach((cb) => cb?.(newSheet));
}

/**
 * 重新取歌单状态
 * @param sheetId
 */
async function refetchSheetDetail(sheetId: string) {
    let sheetDetail = await backend.getSheetItemDetail(sheetId);
    if (!sheetDetail) {
    // 可能已经被删除了
        sheetDetail = {
            id: sheetId,
            title: "已删除歌单",
            artist: "未知作者",
            platform: localPluginName,
        };
    }

    updateSheetDetail(sheetDetail);
}

/**
 * 监听当前某个歌单
 * @param sheetId 歌单ID
 * @param initQuery 是否重新查询
 */
export function useMusicSheet(sheetId: string) {
    const [pendingState, setPendingState] = useState(
        RequestStateCode.PENDING_FIRST_PAGE,
    );
    const [sheetItem, setSheetItem] = useState<IMusic.IMusicSheetItem | null>(
        null,
    );

    // 实时的sheetId
    const realTimeSheetIdRef = useRef(sheetId);
    realTimeSheetIdRef.current = sheetId;

    const pendingStateRef = useRef(pendingState);
    pendingStateRef.current = pendingState;

    useEffect(() => {
        const updateSheet = async (newSheet: IMusic.IMusicSheetItem) => {
            // 如果更新的是当前歌单，则设置
            if (realTimeSheetIdRef.current === newSheet.id) {
                setSheetItem(newSheet);
                setPendingState(RequestStateCode.FINISHED);
            }
        };

        const cbs = updateSheetDetailCallbacks.get(sheetId) ?? new Set();
        cbs.add(updateSheet);
        updateSheetDetailCallbacks.set(sheetId, cbs);

        const targetSheet = musicSheetsStore
            .getValue()
            .find((item) => item.id === sheetId);

        if (targetSheet) {
            setSheetItem({
                ...targetSheet,
                musicList: [],
            });
        }

        setPendingState(RequestStateCode.PENDING_FIRST_PAGE);
        refetchSheetDetail(sheetId);

        return () => {
            cbs?.delete(updateSheet);
        };
    }, [sheetId]);

    return [sheetItem, pendingState] as const;
}

/**
 * 监听当前某个歌单
 * @param sheetId 歌单ID
 * @param initQuery 是否重新查询
 */
// export function useMusicSheet(sheetId: string) {
//   const [pendingState, setPendingState] = useState(
//     RequestStateCode.PENDING_FIRST_PAGE
//   );
//   const [sheetItem, setSheetItem] = useState<IMusic.IMusicSheetItem | null>(
//     null
//   );

//   // 实时的sheetId
//   const realTimeSheetIdRef = useRef(sheetId);
//   realTimeSheetIdRef.current = sheetId;

//   const pendingStateRef = useRef(pendingState);
//   pendingStateRef.current = pendingState;

//   useEffect(() => {
//     const updateSheet = async () => {
//       const start = Date.now();
//       const sheetDetail = await backend.getSheetItemDetail(sheetId);
//       console.log("歌单详情", Date.now() - start, "ms");
//       if (realTimeSheetIdRef.current === sheetId) {
//         console.log("歌单详情", sheetId);
//         setSheetItem(sheetDetail);
//         setPendingState(RequestStateCode.FINISHED);
//       }
//     };

//     const updateSheetCallback = async () => {
//       if (!(pendingStateRef.current & RequestStateCode.LOADING)) {
//         setPendingState(RequestStateCode.PENDING_REST_PAGE);
//         await updateSheet();
//       }
//     };

//     const cbs = updateSheetCbs.get(sheetId) ?? new Set();
//     cbs.add(updateSheetCallback);
//     updateSheetCbs.set(sheetId, cbs);

//     const targetSheet = musicSheetsStore
//       .getValue()
//       .find((item) => item.id === sheetId);

//     if (targetSheet) {
//       setSheetItem({
//         ...targetSheet,
//         musicList: [],
//       });
//     }

//     setPendingState(RequestStateCode.PENDING_FIRST_PAGE);
//     updateSheet();

//     return () => {
//       cbs?.delete(updateSheetCallback);
//     };
//   }, [sheetId]);

//   return [sheetItem, pendingState] as const;
// }

export async function exportAllSheetDetails() {
    return await backend.exportAllSheetDetails();
}

/**************************** 歌单写入服务（T13 透出） ************************
 *
 * 这一组是**唯一**允许改 `musicList` 的入口（差集写入，`$$ref` 安全）。
 * 其他任务（T14 导入 / T15 订阅同步 / T16 聚合刷新 / T17 三视图）请只调这里，
 * 不要直接操作 `backend` 或 Dexie。
 */

export type {
    IReplaceSheetMusicListOptions,
    IReplaceSheetMusicListResult,
    ISheetSyncStatePatch,
    IUpsertSubscribedSheetInput,
    IUpsertSubscribedSheetResult,
    ICreateAggregateSheetInput,
    IAggregateMetaPatch,
} from "../backend";

/**
 * 整体替换歌单内容（差集写入）并刷新内存态。
 * @param sheetId 歌单 id
 * @param newMusicList 目标列表
 * @param options 允许空 / 强制 updateAt / 同步状态
 */
export async function replaceSheetMusicList(
    sheetId: string,
    newMusicList: IMusic.IMusicItem[],
    options: Parameters<typeof backend.replaceSheetMusicList>[2] = {},
) {
    const result = await backend.replaceSheetMusicList(sheetId, newMusicList, options);
    musicSheetsStore.setValue(backend.getAllSheets());
    if (result.ok) {
        refetchSheetDetail(sheetId);
    }
    if (sheetId === defaultSheet.id) {
        refreshFavoriteState();
    }
    return result;
}

/**
 * 创建或更新订阅歌单（按 `(sourcePlatform, sourceListId)` 去重）。
 * @param input 订阅信息
 */
export async function upsertSubscribedSheet(
    input: Parameters<typeof backend.upsertSubscribedSheet>[0],
) {
    const result = await backend.upsertSubscribedSheet(input);
    musicSheetsStore.setValue(backend.getAllSheets());
    refetchSheetDetail(result.sheetId);
    return result;
}

/**
 * 批量取多个歌单的**完整曲目**（按歌单分组返回）。
 *
 * ⚠️ 聚合歌单必须走这个入口取曲目：`useAllSheets()[].musicList` 落库形态是
 * thin refs（只有 `{platform, id}`），拿它去按歌名/歌手/专辑去重会全部落到空身份，
 * 一条都合并不掉（用户报的「聚合后 777 首一首没去重」就是这个原因）。
 *
 * @param sheetIds 歌单 id 列表（自动去重、去空、保序）
 */
export async function getSheetSongsForMerge(sheetIds: readonly string[]) {
    return backend.getSheetSongsForMerge(sheetIds);
}

/**
 * 创建聚合歌单。
 * @param input 聚合信息
 */
export async function createAggregateSheet(
    input: Parameters<typeof backend.createAggregateSheet>[0],
) {
    const result = await backend.createAggregateSheet(input);
    musicSheetsStore.setValue(backend.getAllSheets());
    return result;
}

/**
 * 只更新同步状态（不动内容）。
 * @param sheetId 歌单 id
 * @param patch 状态补丁
 */
export async function updateSyncState(
    sheetId: string,
    patch: Parameters<typeof backend.updateSyncState>[1],
) {
    const result = await backend.updateSyncState(sheetId, patch);
    musicSheetsStore.setValue(backend.getAllSheets());
    return result;
}

/**
 * 更新聚合歌单元信息（来源列表 / 失败来源）。
 * @param sheetId 歌单 id
 * @param patch 元信息
 */
export async function updateAggregateMeta(
    sheetId: string,
    patch: Parameters<typeof backend.updateAggregateMeta>[1],
) {
    const result = await backend.updateAggregateMeta(sheetId, patch);
    musicSheetsStore.setValue(backend.getAllSheets());
    return result;
}

/**
 * 按类型查询歌单（favorite 优先）。
 * @param type 歌单类型
 */
export function querySheetsByType(type?: SheetType) {
    return backend.querySheetsByType(type);
}
