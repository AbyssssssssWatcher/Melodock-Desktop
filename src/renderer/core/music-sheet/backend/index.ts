/**
 * 这里不应该写任何和UI有关的逻辑，只是简单的数据库操作
 *
 * 除了frontend文件夹外，其他任何地方不应该直接调用此处定义的函数
 */

import { localPluginName, musicRefSymbol, sortIndexSymbol, timeStampSymbol } from "@/common/constant";
import { nanoid } from "nanoid";
import musicSheetDB from "../../db/music-sheet-db";
import { produce } from "immer";
import defaultSheet from "../common/default-sheet";
import { getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import { getUserPreferenceIDB, setUserPreferenceIDB } from "@/renderer/utils/user-perference";
import logger from "@shared/logger/renderer";
import {
    collectSheetSongs,
    MISSING_SHEET_MESSAGE,
    type ISheetSongsGroup,
} from "../aggregate-hydrate";
import {
    executeSheetMusicReplace,
    executeUpdateSyncState,
    type IReplaceSheetMusicListOptions,
    type IReplaceSheetMusicListResult,
    type ISheetMusicStoreLike,
    type ISheetSyncStatePatch,
} from "./write-service";

/******************** 内存缓存 ***********************/
// 默认歌单，快速判定是否在列表中
const favoriteMusicListIds = new Set<string>();
// 全部的歌单列表(无详情，只有ID)
let musicSheets: IMusic.IDBMusicSheetItem[] = [];
// 星标的歌单信息
let starredMusicSheets: IMedia.IMediaBase[] = [];

/******************** 方法 ***********************/

/**
 * 获取全部音乐信息
 * @returns
 */
export function getAllSheets() {
    return musicSheets;
}

export function getAllStarredSheets() {
    return starredMusicSheets;
}

/**
 *
 * 查询所有歌单信息（无详情）
 *
 * @returns 全部歌单信息
 */
export async function queryAllSheets() {
    try {
        // 读取全部歌单
        const allSheets = await musicSheetDB.sheets.toArray();

        // 读取兜底（T04/T13）：老库、手工导入的库、以及 addSheet 补 type 之前的窗口期，
        // 都可能出现 type 缺失。这里只归一**内存态**，不写库（写库是迁移 migrateSheetToV3 的职责）。
        for (const sheet of allSheets) {
            if (!sheet.type) {
                sheet.type = sheet.id === defaultSheet.id ? "favorite" : "local";
            }
        }

        const defaultSheetIndex = allSheets.findIndex(item => item.id === defaultSheet.id);

        if (allSheets.length === 0 || defaultSheetIndex === -1) {
            await musicSheetDB.transaction(
                "readwrite",
                musicSheetDB.sheets,
                async () => {
                    musicSheetDB.sheets.put(defaultSheet);
                },
            );
            musicSheets = [defaultSheet, ...allSheets];
        } else {
            const dbDefaultSheet = allSheets.find(
                (item) => item.id === defaultSheet.id,
            );
            dbDefaultSheet.musicList.forEach((mi) => {
                favoriteMusicListIds.add(getMediaPrimaryKey(mi));
            });
            musicSheets = allSheets;

            if (defaultSheetIndex !== 0) {
                allSheets.splice(defaultSheetIndex, 1);
                allSheets.unshift(dbDefaultSheet);
            }
        }

        // 收藏歌单
        return musicSheets;
    } catch (e) {
        console.log(e);
        return musicSheets;
    }
}

/**
 * 查询所有收藏歌单
 * @returns 收藏歌单信息
 */
export async function queryAllStarredSheets() {
    try {
        starredMusicSheets =
            (await getUserPreferenceIDB("starredMusicSheets")) || [];
        return starredMusicSheets;
    } catch {
        return [];
    }
}

/**
 * 新建歌单
 * @param sheetName 歌单名
 * @returns 新建的歌单信息
 */
export async function addSheet(sheetName: string) {
    const id = nanoid();
    const newSheet: IMusic.IMusicSheetItem = {
        id,
        title: sheetName,
        createAt: Date.now(),
        platform: localPluginName,
        musicList: [],
        $$sortIndex: musicSheets[musicSheets.length - 1].$$sortIndex + 1,
        // 数据模型 v3（T04）：新建歌单一律 local；updateAt 与 createAt 分开维护
        type: "local",
        updateAt: Date.now(),
    };
    try {
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            async () => {
                musicSheetDB.sheets.put(newSheet);
            },
        );
        musicSheets = [...musicSheets, newSheet];
        return newSheet;
    } catch {
        throw new Error("新建失败");
    }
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
        if (!newData) {
            return;
        }
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            async () => {
                musicSheetDB.sheets.update(sheetId, newData);
            },
        );

        musicSheets = produce(musicSheets, (draft) => {
            const currentIndex = draft.findIndex((_) => _.id === sheetId);
            if (currentIndex === -1) {
                draft.push(newData as IMusic.IDBMusicSheetItem);
            } else {
                draft[currentIndex] = {
                    ...draft[currentIndex],
                    ...newData,
                };
            }
        });
    } catch (e) {
        // 更新歌单信息失败
        console.log(e);
    }
}

/**
 * 移除歌单
 * @param sheetId 歌单ID
 * @returns 删除后的ID
 */
export async function removeSheet(sheetId: string) {
    try {
        if (sheetId === defaultSheet.id) {
            // 默认歌单不可删除
            return;
        }
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                const targetSheet = musicSheets.find((item) => item.id === sheetId);

                await removeMusicFromSheet(
                    targetSheet.musicList ?? ([] as any),
                    sheetId,
                );
                musicSheetDB.sheets.delete(sheetId);
            },
        );
        musicSheets = musicSheets.filter((it) => it.id !== sheetId);
        return musicSheets;
    } catch (e) {
        console.log(e);
    }
}

/**
 * 清空所有音乐
 * @param sheetId 歌单ID
 * @returns 删除后的ID
 */
export async function clearSheet(sheetId: string) {
    try {
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                const targetSheet = musicSheets.find((item) => item.id === sheetId);
                await removeMusicFromSheet(
                    targetSheet.musicList ?? ([] as any),
                    sheetId,
                );
                targetSheet.musicList = [];
            },
        );
        return [...musicSheets];
    } catch (e) {
        console.log(e);
    }
}

/**
 * 收藏歌单
 * @param sheet
 */
export async function starMusicSheet(sheet: IMedia.IMediaBase) {
    const newSheets = [...starredMusicSheets, sheet];
    await setUserPreferenceIDB("starredMusicSheets", newSheets);
    starredMusicSheets = newSheets;
}

/**
 * 取消收藏歌单
 * @param sheet
 */
export async function unstarMusicSheet(sheet: IMedia.IMediaBase) {
    const newSheets = starredMusicSheets.filter(
        (item) => !isSameMedia(item, sheet),
    );
    await setUserPreferenceIDB("starredMusicSheets", newSheets);
    starredMusicSheets = newSheets;
}

/**
 * 收藏歌单排序
 */

export async function setStarredMusicSheets(sheets: IMedia.IMediaBase[]) {
    await setUserPreferenceIDB("starredMusicSheets", sheets);
    starredMusicSheets = sheets;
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
    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    try {
        // 当前的列表
        const targetSheet = musicSheets.find((item) => item.id === sheetId);
        if (!targetSheet) {
            return;
        }
        // 筛选出不在列表中的项目
        const targetMusicList = targetSheet.musicList;
        // 要添加到音乐列表中的项目
        const validMusicItems = _musicItems.filter(
            (item) => -1 === targetMusicList.findIndex((mi) => isSameMedia(mi, item)),
        );

        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.musicStore,
            musicSheetDB.sheets,
            async () => {
                // 寻找已入库的音乐项目
                const allMusic = await musicSheetDB.musicStore.bulkGet(
                    validMusicItems.map((item) => [item.platform, item.id]),
                );
                allMusic.forEach((mi, index) => {
                    if (mi) {
                        mi[musicRefSymbol] += 1;
                    } else {
                        allMusic[index] = {
                            ...validMusicItems[index],
                            [musicRefSymbol]: 1,
                        };
                    }
                });
                await musicSheetDB.musicStore.bulkPut(allMusic);
                const timeStamp = Date.now();
                await musicSheetDB.sheets
                    .where("id")
                    .equals(sheetId)
                    .modify((obj) => {
                        obj.artwork =
                            validMusicItems[validMusicItems.length - 1]?.artwork ??
                            obj.artwork;
                        /**
                         * 「我喜欢」是「最新收藏在最上面」的信息流语义，
                         * 所以新收藏前插；普通歌单仍按添加顺序追加到末尾。
                         */
                        const addedRefs = validMusicItems.map((item, index) => ({
                            platform: item.platform,
                            id: item.id,
                            [sortIndexSymbol]: index,
                            [timeStampSymbol]: timeStamp,
                            /**
                             * ⚠️ 必须再写一份**字符串键**的 `timeStamp`。
                             *
                             * `timeStampSymbol` 是 Symbol，IndexedDB 的结构化克隆会
                             * **直接丢弃 Symbol 键** —— 落库后时间戳其实不存在，
                             * 回响的「新收藏」因此永远是 0。字符串键才能真的持久化。
                             */
                            timeStamp,
                        }));
                        obj.musicList =
                            sheetId === defaultSheet.id
                                ? [...addedRefs, ...(obj.musicList ?? [])]
                                : [...(obj.musicList ?? []), ...addedRefs];
                        // 有歌进来 = 内容变化（T04/T13）
                        obj.updateAt = timeStamp;
                        targetSheet.artwork = obj.artwork;
                        targetSheet.musicList = obj.musicList;
                        targetSheet.updateAt = obj.updateAt;
                        musicSheets = [...musicSheets];
                    });
            },
        );

        if (sheetId === defaultSheet.id) {
            _musicItems.forEach((mi) => {
                favoriteMusicListIds.add(getMediaPrimaryKey(mi));
            });
        }

        return musicSheets;
    } catch {
        console.log("error!!");
    }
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
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return;
    }
    // 重新组装
    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    const targetMusicList = targetSheet.musicList ?? [];
    const toBeRemovedMusic: IMedia.IMediaBase[] = [];
    const restMusic: IMedia.IMediaBase[] = [];
    for (const mi of targetMusicList) {
        // 用map会更快吧
        if (_musicItems.findIndex((item) => isSameMedia(mi, item)) === -1) {
            // 剩余的音乐
            restMusic.push(mi);
        } else {
            // 将要删除的音乐
            toBeRemovedMusic.push(mi);
        }
    }

    try {
        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                // 寻找引用
                const toBeRemovedMusicDetail = await musicSheetDB.musicStore.bulkGet(
                    toBeRemovedMusic.map((item) => [item.platform, item.id]),
                );
                // 如果引用计数为0，进入删除队列
                const needDelete: any[] = [];
                // 如果不为0，进入更新队列
                const needUpdate: any[] = [];
                toBeRemovedMusicDetail.forEach((musicItem) => {
                    if (!musicItem) {
                        return;
                    }
                    musicItem[musicRefSymbol]--;
                    if (musicItem[musicRefSymbol] === 0) {
                        needDelete.push([musicItem.platform, musicItem.id]);
                    } else {
                        needUpdate.push(musicItem);
                    }
                });
                await musicSheetDB.musicStore.bulkDelete(needDelete);
                await musicSheetDB.musicStore.bulkPut(needUpdate);

                // 当前的最后一首歌
                const lastMusic = restMusic[restMusic.length - 1];
                // 更新当前歌单的封面
                let newArtwork: string;
                if (lastMusic) {
                    newArtwork = (
                        await musicSheetDB.musicStore.get([
                            lastMusic.platform,
                            lastMusic.id,
                        ])
                    ).artwork;
                }

                await musicSheetDB.sheets
                    .where("id")
                    .equals(sheetId)
                    .modify((obj) => {
                        obj.artwork = newArtwork;
                        obj.musicList = restMusic;
                        // 有歌被移除 = 内容变化（T04/T13）
                        obj.updateAt = Date.now();
                        // 修改 MusicSheets
                        targetSheet.artwork = newArtwork;
                        targetSheet.musicList = obj.musicList;
                        targetSheet.updateAt = obj.updateAt;
                        musicSheets = [...musicSheets];
                    });
            },
        );

        if (sheetId === defaultSheet.id) {
            // 从默认歌单里删除
            toBeRemovedMusic.forEach((mi) => {
                favoriteMusicListIds.delete(getMediaPrimaryKey(mi));
            });
        }
    } catch (e) {
        console.log(e);
        throw e;
    }
}

/**
 * 把歌单里的 **thin refs**（只有 `{platform, id}`）水合成完整曲目。
 *
 * 库里的 `IDBMusicSheetItem.musicList` 只存 `{platform, id, $$sortIndex}`，
 * 完整元信息（歌名 / 歌手 / 专辑 / 时长）在 `musicStore`。任何**按元信息做判断**的逻辑
 * （聚合去重最典型）都必须先走这一步，否则拿到的是空壳。
 *
 * `bulkGet` 对已被引用计数回收的行会返回 `undefined`，这里直接丢掉 ——
 * 上层若拿到 `undefined` 会在渲染或去重里炸。
 *
 * @param musicList thin refs（保持顺序）
 * @returns 完整曲目（顺序与入参一致；缺失行被剔除）
 */
async function hydrateMusicRefs(
    musicList: readonly IMedia.IMediaBase[],
): Promise<IMusic.IMusicItem[]> {
    if (!musicList.length) {
        return [];
    }
    // 取太多歌曲时会卡顿， 1000首歌大约100ms
    const groupSize = 800;
    const groupNum = Math.ceil(musicList.length / groupSize);
    const result: IMusic.IMusicItem[] = [];

    for (let i = 0; i < groupNum; ++i) {
        const sliceResult = await musicSheetDB.transaction(
            "readonly",
            musicSheetDB.musicStore,
            async () => {
                return await musicSheetDB.musicStore.bulkGet(
                    musicList
                        .slice(i * groupSize, (i + 1) * groupSize)
                        .map((item) => [item.platform, item.id]),
                );
            },
        );

        for (const item of sliceResult ?? []) {
            if (item) {
                result.push(item as IMusic.IMusicItem);
            }
        }
    }

    return result;
}

/** 获取歌单内的歌曲详细信息 */
export async function getSheetItemDetail(
    sheetId: string,
): Promise<IMusic.IMusicSheetItem | null> {
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return null;
    }
    const musicList = await hydrateMusicRefs(targetSheet.musicList ?? []);

    return {
        ...targetSheet,
        musicList,
    } as IMusic.IMusicSheetItem;
}

/**
 * 批量取多个歌单的**完整曲目**（按歌单分组返回，聚合歌单构建专用）。
 *
 * 聚合的输入必须水合：`useAllSheets()[].musicList` 是 thin refs（只有 `{platform, id}`），
 * 直接喂给 `dedupeBySongIdentity` 会全部落到「空身份」→ 一条都合并不掉
 * （用户报的「三个歌单 777 首，聚合后还是 777 首」就是这个）。
 *
 * 实现复用 `getSheetItemDetail`（内部 800 一批 `bulkGet` `musicStore`），
 * 分组/去重/单张失败隔离的编排在纯函数 `collectSheetSongs` 里（可单测）。
 *
 * @param sheetIds 歌单 id 列表（会自动去重、去空、保序）
 * @returns 每张歌单的完整曲目（失败的那张 `songs` 为空并带 `error`，不拖累其它张）
 *
 * @example
 * // 三个订阅歌单合计 777 条 thin refs → 三组带 title/artist/album/duration 的完整项
 * const groups = await getSheetSongsForMerge([sheetA, sheetB, sheetC]);
 */
export async function getSheetSongsForMerge(
    sheetIds: readonly string[],
): Promise<ISheetSongsGroup[]> {
    const groups = await collectSheetSongs(
        sheetIds,
        async (sheetId) => {
            const detail = await getSheetItemDetail(sheetId);
            if (!detail) {
                // 歌单已被删除（弹窗打开期间取消订阅 / 换了账号）→ 必须当失败处理，
                // 不能返回空数组冒充「空歌单」，否则聚合会静默少掉一整张来源。
                throw new Error(MISSING_SHEET_MESSAGE);
            }
            return (detail.musicList ?? []) as IMusic.IMusicItem[];
        },
        (sheetId, error) => {
            logger.logError(
                "music-sheet:aggregate-hydrate",
                new Error(`歌单 ${sheetId} 曲目水合失败：${error.message}`),
            );
        },
    );

    // 缺专辑不会让曲目变成「空身份」，`mergeAggregateMusicList.hydrated` 抓不到它，
    // 但会让跨平台同曲更难合并（实测同一批 777 首：专辑全在合并 195 条，专辑全丢只合并 112 条）。
    // 这里只记一条信息级日志，不改任何合并结果。
    // `hydratedCount > 0` 是必要前提：thin refs 场景下「全部缺专辑」是水合失败的副产物，
    // 那时 `hydrated=false` 的 error 已经说明了问题，再打一条「777 条都缺专辑」只会误导。
    for (const group of groups) {
        if (group.hydratedCount > 0 && group.albumMissingCount > 0) {
            logger.logInfo("music-sheet:aggregate-hydrate", {
                sheetId: group.sheetId,
                albumMissing: group.albumMissingCount,
                total: group.songs.length,
                hint: "这些曲目会退化为「名|歌手|时长秒」键，跨平台合并数可能偏多",
            });
        }
    }

    return groups;
}

/**
 * 某首歌是否被标记为喜欢
 * @param musicItem
 * @returns
 */
export function isFavoriteMusic(musicItem: IMusic.IMusicItem) {
    return favoriteMusicListIds.has(getMediaPrimaryKey(musicItem));
}

/** 导出所有歌单信息 */
export async function exportAllSheetDetails() {
    return await musicSheetDB.transaction(
        "readonly",
        musicSheetDB.musicStore,
        async () => {
            const allSheets = musicSheets;
            if (!allSheets) {
                return [];
            }
            const musicLists = await Promise.all(
                allSheets.map((sheet) =>
                    musicSheetDB.musicStore.bulkGet(
                        (sheet.musicList ?? []).map((item) => [item.platform, item.id]),
                    ),
                ),
            );

            const allSheetDetails = produce(allSheets, (draft) => {
                draft.forEach((sheet, index) => {
                    sheet.musicList = musicLists[index];
                });
            });

            return allSheetDetails;
        },
    );
}
/**************************** 歌单写入服务（对外入口） ************************
 *
 * 内核（差集算法 + 事务体）在 `./write-service.ts`（不依赖 Dexie 实例与 i18n，可离线单测）。
 * 本文件只做三件事：绑定 `musicSheetDB`、同步内存缓存（`musicSheets` / `favoriteMusicListIds`）、
 * 暴露给上层。**不要**在别处再写改 `musicList` 的路径。
 */

export * from "./write-service";

/**
 * 把一次写入的结果镜像到内存缓存。
 *
 * 只做镜像：所有判断已经在事务里完成，这里不允许再引发任何写入。
 *
 * @param sheetId 歌单 id
 * @param musicList 写入后的引用序列（未写入时 undefined）
 * @param sheetPatch 实际提交的字段补丁
 */
function syncSheetMemoryCache(
    sheetId: string,
    musicList: IMedia.IMediaBase[] | undefined,
    sheetPatch: Record<string, unknown> | undefined,
): void {
    const target = musicSheets.find((item) => item.id === sheetId);
    if (!target) {
        return;
    }
    if (musicList) {
        target.musicList = musicList;
        if (sheetId === defaultSheet.id) {
            // 「我喜欢」的内存索引必须整体重建，否则会出现「已收藏但仍显示未收藏」
            favoriteMusicListIds.clear();
            for (const ref of musicList) {
                favoriteMusicListIds.add(getMediaPrimaryKey(ref));
            }
        }
    }
    if (sheetPatch) {
        Object.assign(target, sheetPatch);
    }
    musicSheets = [...musicSheets];
}

/**
 * **把歌单内容整体替换为 `newMusicList`（差集写入，`$$ref` 安全）**
 *
 * 这是订阅同步 / 聚合刷新 / 导入在线歌单 / 拖拽排序共用的唯一内容写入入口。
 *
 * @param sheetId 歌单 id
 * @param newMusicList 目标歌曲列表（顺序即最终顺序；重复项只保留第一次出现）
 * @param options 选项（见 `IReplaceSheetMusicListOptions`）
 * @returns 写入结果；`ok:false` 时 `reason` 说明原因（空结果被拦下 / 歌单不存在 / 异常）
 *
 * @example
 * // 订阅同步：解析失败返回空数组时，不允许清空用户歌单
 * const r = await replaceSheetMusicList(sheetId, parsedSongs, {
 *   syncState: { status: "ok", syncedAt: Date.now() },
 * });
 * if (!r.ok && r.reason === "emptyBlocked") {
 *     // 提示用户「本次未获取到歌曲，已保留原内容」
 * }
 */
export async function replaceSheetMusicList(
    sheetId: string,
    newMusicList: IMusic.IMusicItem[],
    options: IReplaceSheetMusicListOptions = {},
): Promise<IReplaceSheetMusicListResult> {
    try {
        const output = await executeSheetMusicReplace(
            musicSheetDB as unknown as ISheetMusicStoreLike,
            sheetId,
            newMusicList,
            options,
        );
        syncSheetMemoryCache(sheetId, output.musicList, output.sheetPatch);
        return output.result;
    } catch (e) {
        logger.logError("music-sheet:replace", e as Error);
        return {
            ok: false,
            reason: "error",
            changed: false,
            orderChanged: false,
            added: 0,
            removed: 0,
            kept: 0,
            deduped: 0,
            total: 0,
        };
    }
}

/** 订阅歌单的创建/更新入参 */
export interface IUpsertSubscribedSheetInput {
    /** 订阅源链接原文（用户粘贴的那串） */
    sourceUrl?: string;
    /** 订阅源平台（只有 wy / tx） */
    sourcePlatform: OnlinePlatform;
    /** 远端歌单 id */
    sourceListId: string;
    /** 歌单标题（远端最新标题） */
    title: string;
    /** 封面 */
    cover?: string;
    /** 描述 */
    description?: string;
    /** 远端声明的总数（仅展示） */
    songCount?: number;
    /** 歌曲列表（不传则只更新元信息，不动内容） */
    musicList?: IMusic.IMusicItem[];
    /** 透传给 `replaceSheetMusicList`：确认远端为空时才允许清空 */
    allowEmpty?: boolean;
    /**
     * **同步减少保护**（W5）：透传给 `replaceSheetMusicList`。
     *
     * 只有订阅同步会传；命中时内容一行都不写，返回 `reason: "shrinkBlocked"`。
     */
    shrinkGuard?: {
        /** 触发阈值；`<= 0` 表示关闭保护 */
        threshold: number;
    };
    /** 同步时间（默认 now） */
    syncedAt?: number;
}

/** 订阅歌单创建/更新结果 */
export interface IUpsertSubscribedSheetResult {
    sheetId: string;
    /** 本次是否新建 */
    created: boolean;
    /** 内容写入结果（未传 `musicList` 时为 undefined） */
    replace?: IReplaceSheetMusicListResult;
}

/**
 * 创建或更新订阅歌单（按 `(sourcePlatform, sourceListId)` 去重，不重复建）。
 *
 * - 已存在 → 只更新元信息（标题/封面/描述/总数/源链接），**不动 `updateAt`**（元信息变化不是内容变化）；
 * - 不存在 → 新建 `type: "subscribed"`，`$$sortIndex` 追加末尾，`syncStatus: "idle"`；
 * - 传了 `musicList` → 复用 `replaceSheetMusicList` 写内容（`$$ref` 只走一条路径）。
 *
 * @param input 订阅信息
 */
export async function upsertSubscribedSheet(
    input: IUpsertSubscribedSheetInput,
): Promise<IUpsertSubscribedSheetResult> {
    const now = input.syncedAt ?? Date.now();
    const allSheets = await musicSheetDB.sheets.toArray();
    const existing = allSheets.find(
        (sheet) =>
            sheet.type === "subscribed" &&
            sheet.sourcePlatform === input.sourcePlatform &&
            sheet.sourceListId === input.sourceListId,
    );

    if (existing) {
        const metaPatch: Record<string, unknown> = {
            title: input.title,
            artwork: input.cover ?? existing.artwork,
            description: input.description ?? existing.description,
            worksNum: input.songCount ?? existing.worksNum,
            sourceUrl: input.sourceUrl ?? existing.sourceUrl,
        };
        await musicSheetDB.sheets.update(existing.id, metaPatch);
        syncSheetMemoryCache(existing.id, undefined, metaPatch);

        if (input.musicList) {
            const replace = await replaceSheetMusicList(existing.id, input.musicList, {
                allowEmpty: input.allowEmpty,
                shrinkGuard: input.shrinkGuard,
                syncState: { status: "ok", syncedAt: now },
            });
            return { sheetId: existing.id, created: false, replace };
        }
        return { sheetId: existing.id, created: false };
    }

    const lastSortIndex = musicSheets.length
        ? Math.max(...musicSheets.map((item) => Number(item.$$sortIndex) || 0))
        : 0;
    const newSheet: IMusic.IDBMusicSheetItem = {
        id: nanoid(),
        title: input.title,
        platform: localPluginName,
        artwork: input.cover,
        description: input.description,
        musicList: [],
        worksNum: input.songCount,
        createAt: now,
        updateAt: now,
        $$sortIndex: lastSortIndex + 1,
        type: "subscribed",
        sourceUrl: input.sourceUrl,
        sourcePlatform: input.sourcePlatform,
        sourceListId: input.sourceListId,
        syncStatus: "idle",
    };
    await musicSheetDB.sheets.put(newSheet);
    musicSheets = [...musicSheets, newSheet];

    if (input.musicList) {
        const replace = await replaceSheetMusicList(newSheet.id, input.musicList, {
            allowEmpty: input.allowEmpty,
            shrinkGuard: input.shrinkGuard,
            syncState: { status: "ok", syncedAt: now },
        });
        return { sheetId: newSheet.id, created: true, replace };
    }
    return { sheetId: newSheet.id, created: true };
}

/** 聚合歌单创建入参 */
export interface ICreateAggregateSheetInput {
    title: string;
    cover?: string;
    description?: string;
    /** 来源列表（快照） */
    aggregateSources: ISheet.IAggregateSourceMeta[];
    /** 失败的来源（部分失败仍可建） */
    aggregateFailedSources?: ISheet.IAggregateFailedSource[];
    /** 合并后的歌曲（不传则先建空歌单，由 T16 刷新时再写） */
    musicList?: IMusic.IMusicItem[];
    allowEmpty?: boolean;
    /**
     * 聚合形态（缺省 = `snapshot` 聚合为收藏）。
     *
     * `subscribe` 的聚合歌单由同步器按 `aggregateSources` 持续刷新，且不可手动增删；
     * `snapshot` 是本地快照，用户可自由编辑。只读语义由 `(type, aggregateMode)` 共同决定，
     * 见 `MusicSheetlikeView/sheet-exists.ts`。
     */
    aggregateMode?: AggregateMode;
}

/**
 * 创建聚合歌单（`type: "aggregate"`）。
 *
 * 内容写入复用 `replaceSheetMusicList`；后续刷新请用
 * `replaceSheetMusicList` + `updateAggregateMeta`，不要另写改 `musicList` 的路径。
 *
 * @param input 聚合歌单信息
 */
export async function createAggregateSheet(
    input: ICreateAggregateSheetInput,
): Promise<{ sheetId: string; replace?: IReplaceSheetMusicListResult }> {
    const now = Date.now();
    const lastSortIndex = musicSheets.length
        ? Math.max(...musicSheets.map((item) => Number(item.$$sortIndex) || 0))
        : 0;
    const newSheet: IMusic.IDBMusicSheetItem = {
        id: nanoid(),
        title: input.title,
        platform: localPluginName,
        artwork: input.cover,
        description: input.description,
        musicList: [],
        createAt: now,
        updateAt: now,
        $$sortIndex: lastSortIndex + 1,
        type: "aggregate",
        aggregateSources: input.aggregateSources,
        aggregateFailedSources: input.aggregateFailedSources,
        syncStatus: "idle",
        // 不传 = 老口径 `snapshot`（聚合为收藏）；显式传给「聚合为订阅」
        aggregateMode: input.aggregateMode,
    };
    await musicSheetDB.sheets.put(newSheet);
    musicSheets = [...musicSheets, newSheet];

    if (input.musicList) {
        const replace = await replaceSheetMusicList(newSheet.id, input.musicList, {
            allowEmpty: input.allowEmpty,
            syncState: { status: "ok", syncedAt: now },
        });
        return { sheetId: newSheet.id, replace };
    }
    return { sheetId: newSheet.id };
}

/**
 * **只更新同步状态，绝不碰 `musicList`**（执行体在 `write-service.ts`）。
 *
 * @param sheetId 歌单 id
 * @param patch 状态补丁
 * @returns 是否写入成功（歌单不存在时 false）
 */
export async function updateSyncState(
    sheetId: string,
    patch: ISheetSyncStatePatch,
): Promise<boolean> {
    try {
        const sheetPatch = await executeUpdateSyncState(
            musicSheetDB as unknown as ISheetMusicStoreLike,
            sheetId,
            patch,
        );
        if (!sheetPatch) {
            return false;
        }
        syncSheetMemoryCache(sheetId, undefined, sheetPatch);
        return true;
    } catch (e) {
        logger.logError("music-sheet:sync-state", e as Error);
        return false;
    }
}

/** 聚合元信息补丁（只改元信息，不改内容） */
export interface IAggregateMetaPatch {
    title?: string;
    cover?: string;
    description?: string;
    aggregateSources?: ISheet.IAggregateSourceMeta[];
    aggregateFailedSources?: ISheet.IAggregateFailedSource[];
}

/**
 * 更新聚合歌单的元信息（来源列表 / 失败来源 / 标题 / 封面）。
 *
 * 对应 TASKS T13 里 `updateAggregate(sheetId, aggregate, newList)` 的**元信息部分**；
 * `newList` 部分请调 `replaceSheetMusicList`（避免出现两条都能改 `musicList` 的路径）。
 *
 * @param sheetId 歌单 id
 * @param patch 元信息
 */
export async function updateAggregateMeta(
    sheetId: string,
    patch: IAggregateMetaPatch,
): Promise<boolean> {
    try {
        const sheetPatch: Record<string, unknown> = {};
        if (patch.title !== undefined) {
            sheetPatch.title = patch.title;
        }
        if (patch.cover !== undefined) {
            sheetPatch.artwork = patch.cover;
        }
        if (patch.description !== undefined) {
            sheetPatch.description = patch.description;
        }
        if (patch.aggregateSources !== undefined) {
            sheetPatch.aggregateSources = patch.aggregateSources;
        }
        if (patch.aggregateFailedSources !== undefined) {
            sheetPatch.aggregateFailedSources = patch.aggregateFailedSources;
        }
        if (Object.keys(sheetPatch).length === 0) {
            return false;
        }
        const changed = await musicSheetDB.sheets.update(sheetId, sheetPatch);
        if (!changed) {
            return false;
        }
        syncSheetMemoryCache(sheetId, undefined, sheetPatch);
        return true;
    } catch (e) {
        logger.logError("music-sheet:aggregate-meta", e as Error);
        return false;
    }
}

/** 歌单类型排序权重（「我的」页展示顺序：favorite → local → subscribed → aggregate） */
const SHEET_TYPE_RANK: Record<SheetType, number> = {
    favorite: 0,
    local: 1,
    subscribed: 2,
    aggregate: 3,
};

/**
 * 按类型查询歌单（同步读内存，供「我的」页分组；`favorite` 永远排最前）。
 *
 * `type` 缺失时按 `local` 处理（与 `queryAllSheets` 的兜底口径一致）。
 *
 * @param type 歌单类型；不传则返回全部（仍按 favorite 优先排序）
 */
export function querySheetsByType(type?: SheetType): IMusic.IDBMusicSheetItem[] {
    const readType = (sheet: IMusic.IDBMusicSheetItem): SheetType =>
        sheet.type ?? (sheet.id === defaultSheet.id ? "favorite" : "local");

    const list = type
        ? musicSheets.filter((sheet) => readType(sheet) === type)
        : [...musicSheets];

    return list.sort((a, b) => {
        const rankDiff = SHEET_TYPE_RANK[readType(a)] - SHEET_TYPE_RANK[readType(b)];
        if (rankDiff !== 0) {
            return rankDiff;
        }
        return (Number(a.$$sortIndex) || 0) - (Number(b.$$sortIndex) || 0);
    });
}
