import { produce } from "immer";
import { useCallback, useRef } from "react";
import { searchResultsStore } from "../store/search-result";
import { RequestStateCode } from "@/common/constant";
import PluginManager from "@shared/plugin-manager/renderer";
import searchPlatformStore, {
    isPlatformSelected,
    normalizeSearchPlatformSelection,
} from "../store/search-platform";
import {
    fetchBuiltinPage,
    isBuiltinSearchableType,
    type IBuiltinSearchSource,
} from "./builtin-media";

/**
 * 内置搜索源（**能力声明**）。
 *
 * 落雪音源脚本（用户导入的 .js）**只提供 musicUrl / lyric / pic，没有 search**，
 * 所以搜索必须走主进程的 `platform-adapter`（各平台公开搜索接口）。
 *
 * `hash` 用 `@builtin/` 前缀，与真实插件的 hash 不会冲突；
 * `types` 是**该平台实际能搜的类型**，不是「期望它能搜」——
 * 声明了却没有实现的话，那个桶会永远停在 PENDING，整页一直转圈。
 *
 * 四家的能力差异（均已实测）：
 * - `wy` / `tx`：歌曲、专辑、歌手、歌单全有；
 * - `kw`：四类都有（歌曲搜索的 `search()` 已实现，`ft=music`）；
 * - `kg`：四类都有 —— 歌曲 `search/song`、专辑 `search/album`、歌单 `search/special`、
 *   歌手 `search/singer`（2026-11 匿名实测可用；歌手 id = `singerid`，与
 *   `getArtistDetail` / `getArtistSongs` / `getArtistAlbums` 的入参口径一致）。
 *
 * ⚠️ 这里声明的是**能力**：某平台没实现的类型**不能**声明 —— 否则那个桶会永远停在
 * PENDING，整页一直转圈（历史上 kg 就是这样没有 artist 桶的）。
 *
 * `qishui` 不列入：它没有免签名的搜索接口（`qishui.ts` 的 `search()` 恒返回
 * `null`），只有链接解析能力。它也已经从搜索平台复选框里移除。
 */
export const BUILTIN_SEARCH_SOURCES: readonly IBuiltinSearchSource[] = [
    {
        hash: "@builtin/wy",
        platform: "wy",
        label: "网易云",
        types: ["music", "album", "artist", "sheet"],
    },
    {
        hash: "@builtin/tx",
        platform: "tx",
        label: "QQ音乐",
        types: ["music", "album", "artist", "sheet"],
    },
    {
        hash: "@builtin/kw",
        platform: "kw",
        label: "酷我",
        types: ["music", "album", "artist", "sheet"],
    },
    {
        hash: "@builtin/kg",
        platform: "kg",
        label: "酷狗",
        types: ["music", "album", "artist", "sheet"],
    },
];

/**
 * 兼容导出：能力判断改为「看具体某个源的 `types`」。
 *
 * 旧签名是 `isBuiltinSearchableType(type)`，内部硬编码 `type === "music"`——
 * 那正是专辑/歌手/歌单三个分页永远空着的根因。现在它需要知道问的是哪个源。
 * 全仓已 grep 确认：没有其它调用点依赖旧签名。
 */
export { isBuiltinSearchableType };
export type { IBuiltinSearchSource };

/**
 * 追加翻页结果并去重（按 `platform + id`）。
 *
 * 为什么必须去重：平台深翻并不可靠 —— probe 实测 wy 的 offset 过大会忽略 limit
 * 把近全量结果再吐一遍，kw 的 `rn` 超过 total 也会多给。不去重的话无限滚动列表里
 * 会出现成片重复项（列表用 index 当 key，看起来就是「同一张专辑出现两次」）。
 *
 * @param prev 已有数据
 * @param next 本次新到的一页
 * @returns 去重后的合并结果（保持原有顺序，新数据追加在后）
 */
function mergeUniqueById<T extends { id?: string; platform?: string }>(
    prev: T[],
    next: T[],
): T[] {
    const keyOf = (item: T) => `${item?.platform ?? ""}\u0000${item?.id ?? ""}`;
    const seen = new Set(prev.map(keyOf));
    const merged = [...prev];
    next.forEach((item) => {
        const key = keyOf(item);
        if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
        }
    });
    return merged;
}

export default function useSearch() {
    const searchResults = searchResultsStore.getValue();
    const setSearchResults = searchResultsStore.setValue;

    // 当前正在搜索
    const currentQueryRef = useRef<string>("");

    /**
   * query: 搜索词
   * queryPage: 搜索页码
   * type: 搜索类型
   * pluginHash: 搜索条件
   */
    const search = useCallback(
        async function (
            query?: string,
            queryPage?: number,
            type?: IMedia.SupportMediaType,
            pluginHash?: string,
        ) {
            /** 如果没有指定插件，就用所有插件搜索 */

            let pluginDelegates: IPlugin.IPluginDelegate[] = [];

            if (pluginHash) {
                const tgtPlugin = PluginManager.getPluginByHash(pluginHash);
                if (tgtPlugin) {
                    pluginDelegates = [tgtPlugin];
                }
            } else {
                pluginDelegates = PluginManager.getSupportedPlugin("search");
            }

            /**
             * 内置平台搜索。
             *
             * 与插件搜索并行执行：插件是「MF 插件源」，内置是「平台直连源」，
             * 两者结果各自独立存进 `searchResults[type][hash]`，UI 按类型 tab 分别展示。
             *
             * 三重过滤：指定插件 → 用户勾选的平台（多选）→ 该源是否支持这个媒体类型。
             * 最后一条是关键：以前 `isBuiltinSearchableType` 只放行 music，
             * 专辑 / 歌手 / 歌单三个分页因此永远是空的。
             */
            const builtinSearchType: IMedia.SupportMediaType = type ?? "music";
            const selectedPlatforms = normalizeSearchPlatformSelection(
                searchPlatformStore.getValue(),
            );
            const builtinTargets = (
                pluginHash
                    ? BUILTIN_SEARCH_SOURCES.filter((item) => item.hash === pluginHash)
                    : BUILTIN_SEARCH_SOURCES
            ).filter(
                (item) =>
                    isPlatformSelected(selectedPlatforms, item.platform) &&
                    isBuiltinSearchableType(item, builtinSearchType),
            );

            if (builtinTargets.length) {
                /**
                 * **逐平台各取一页**，而不是「一次 searchAllPlatforms 拿全家」。
                 *
                 * 两个原因：
                 * 1. 一家失败不该连坐另外两家（旧实现里 `searchAllPlatforms` 一旦 reject，
                 *    只能把所有内置源一起置 FINISHED，四家全部空白）；
                 * 2. 每个源有自己的结果桶，进度天然可能不一致（某家先到底、某家这页失败），
                 *    共用一个 `page` 会让落后的那家被「page 没前进」判成重复请求而永远跳过。
                 *
                 * 这里不用 `Promise.allSettled` 包一层：`fetchBuiltinPage` 承诺**永不抛错**，
                 * 且每个任务自己带了 catch，allSettled 套上去只是空转（还会多一层缩进）。
                 * 也无法 `await` —— 下面的插件搜索必须立刻开跑，不能等内置源返回。
                 */
                builtinTargets.forEach((source) => {
                    const prev = searchResults[builtinSearchType]?.[source.hash];
                    const newSearch =
                        (query !== undefined && query !== prev?.query) ||
                        prev?.page === undefined;
                    const builtinQuery = query ?? prev?.query ?? "";
                    const page =
                        queryPage ?? (newSearch ? 1 : (prev?.page ?? 0) + 1);

                    // 还没有关键词（首次进页面）或页码没前进 → 不发请求
                    if (!builtinQuery) {
                        return;
                    }
                    if (
                        builtinQuery === prev?.query &&
                        page <= (prev?.page ?? 0)
                    ) {
                        return;
                    }

                    /**
                     * 防串词锚点。
                     * 多个源共享同一个 ref 是**刻意**的：这里只需要一个语义
                     * 「当前还在搜的词是不是这个」，而同一轮里各家拿到的 query 相同；
                     * 换词后旧结果回来时 `!==` 就成立，整批作废。
                     */
                    currentQueryRef.current = builtinQuery;

                    // 先置 pending：翻页时保留已有数据，新搜索时清空
                    setSearchResults(
                        produce((draft) => {
                            const bucket: any = draft[builtinSearchType];
                            bucket[source.hash] = {
                                state: newSearch
                                    ? RequestStateCode.PENDING_FIRST_PAGE
                                    : RequestStateCode.PENDING_REST_PAGE,
                                data: newSearch
                                    ? []
                                    : (bucket[source.hash]?.data ?? []),
                                query: builtinQuery,
                                page,
                            };
                        }),
                    );

                    fetchBuiltinPage(
                        source,
                        builtinSearchType,
                        builtinQuery,
                        page,
                    )
                        .then((pageResult) => {
                            if (currentQueryRef.current !== builtinQuery) {
                                // 用户已经换成别的词，这批结果作废
                                return;
                            }
                            setSearchResults(
                                produce((draft) => {
                                    const bucket: any = draft[builtinSearchType];
                                    const prevData: any[] =
                                        bucket[source.hash]?.data ?? [];
                                    bucket[source.hash] = {
                                        state: pageResult.isEnd
                                            ? RequestStateCode.FINISHED
                                            : RequestStateCode.PARTLY_DONE,
                                        query: builtinQuery,
                                        page,
                                        data: newSearch
                                            ? pageResult.data
                                            : mergeUniqueById(
                                                prevData,
                                                pageResult.data,
                                            ),
                                    };
                                }),
                            );
                        })
                        .catch(() => {
                            /**
                             * 兜底：`fetchBuiltinPage` 承诺不抛，但状态必须收敛 ——
                             * 停在 PENDING 的话底部会一直转圈，用户以为卡死。
                             */
                            setSearchResults(
                                produce((draft) => {
                                    const prevItem: any =
                                        draft[builtinSearchType]?.[source.hash];
                                    if (prevItem) {
                                        prevItem.state = RequestStateCode.FINISHED;
                                    }
                                }),
                            );
                        });
                });
            }

            // 使用选中插件搜素
            pluginDelegates.forEach(async (pluginDelegate) => {
                const _platform = pluginDelegate.platform;
                const _hash = pluginDelegate.hash;

                if (!_platform || !_hash) {
                    // 插件无效
                    return;
                }

                const searchType = type ?? pluginDelegate.defaultSearchType ?? "music";
                console.log("Search: ", query, searchType, _platform);

                // 上一份搜索结果
                const prevPluginResult = searchResults[searchType][pluginDelegate.hash];
                /** 上一份搜索还没返回/已经结束 */
                if (
                    (prevPluginResult?.state === RequestStateCode.PENDING_REST_PAGE ||
                        prevPluginResult?.state === RequestStateCode.FINISHED) &&
                    undefined === query
                ) {
                    return;
                }

                // 是否是一次新的搜索
                const newSearch =
                    (query !== undefined && query !== prevPluginResult?.query) ||
                    prevPluginResult?.page === undefined;

                // 本次搜索关键词
                currentQueryRef.current = query =
                    query ?? prevPluginResult?.query ?? "";

                /** 搜索的页码 */
                const page =
                    queryPage ?? newSearch ? 1 : (prevPluginResult?.page ?? 0) + 1;

                if (
                    query === prevPluginResult?.query &&
                    queryPage <= prevPluginResult?.page
                ) {
                    // 重复请求
                    return;
                }

                try {
                    setSearchResults(
                        produce((draft) => {
                            const prevMediaResult: any = draft[searchType];
                            prevMediaResult[_hash] = {
                                state: newSearch
                                    ? RequestStateCode.PENDING_FIRST_PAGE
                                    : RequestStateCode.PENDING_REST_PAGE,
                                // @ts-ignore
                                data: newSearch ? [] : prevMediaResult[_hash]?.data ?? [],
                                query: query,
                                page,
                            };
                        }),
                    );
                    const result = await PluginManager.callPluginDelegateMethod(
                        pluginDelegate,
                        "search",
                        query,
                        page,
                        searchType,
                    );
                    console.log(
                        "SEARCH",
                        result,
                        query,
                        page,
                        searchType,
                        pluginDelegate.platform,
                    );
                    /** 如果搜索结果不是本次结果 */
                    if (currentQueryRef.current !== query) {
                        return;
                    }
                    if (!result) {
                        throw new Error("搜索结果为空");
                    }
                    setSearchResults(
                        produce((draft) => {
                            const prevMediaResult = draft[searchType];
                            const prevPluginResult: any = prevMediaResult[_hash] ?? {
                                data: [],
                            };
                            const currResult = result.data ?? [];

                            prevMediaResult[_hash] = {
                                state:
                                    result?.isEnd === false && result?.data?.length
                                        ? RequestStateCode.PARTLY_DONE
                                        : RequestStateCode.FINISHED,
                                query,
                                page,
                                data: newSearch
                                    ? currResult
                                    : (prevPluginResult.data ?? []).concat(currResult),
                            };
                            return draft;
                        }),
                    );
                } catch (e: any) {
                    setSearchResults(
                        produce((draft) => {
                            const prevMediaResult = draft[searchType];
                            const prevPluginResult =
                                prevMediaResult[_hash] ??
                                ({
                                    data: [] as any[],
                                } as any);

                            prevPluginResult.state =
                                page === 1
                                    ? RequestStateCode.FINISHED
                                    : RequestStateCode.PARTLY_DONE;
                            return draft;
                        }),
                    );
                }
            });
        },
        [searchResults],
    );

    return search;
}
