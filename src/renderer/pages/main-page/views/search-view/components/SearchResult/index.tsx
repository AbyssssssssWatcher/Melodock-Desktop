import { useEffect, memo, useMemo } from "react";
import "./index.scss";
import Condition from "@/renderer/components/Condition";
import AlbumResult from "./AlbumResult";
import MusicResult from "./MusicResult";
import ArtistResult from "./ArtistResult";
import { searchResultsStore } from "../../store/search-result";
import searchPlatformStore, { isPlatformSelected } from "../../store/search-platform";
import { RequestStateCode } from "@/common/constant";
import Loading from "@/renderer/components/Loading";
import useSearch, { BUILTIN_SEARCH_SOURCES } from "../../hooks/useSearch";
import SwitchCase from "@/renderer/components/SwitchCase";
import SheetResult from "./SheetResult";
import { isBuiltinSourceHash } from "@shared/plugin-manager/renderer";
import { rankSearchResults } from "../../hooks/search-ranking";

interface ISearchResultProps {
    type: IMedia.SupportMediaType;
    query: string;
    plugins: IPlugin.IPluginDelegate[];
}

/** 内置源 hash → 平台 key（`@builtin/wy` → `wy`），用来按平台筛选结果桶 */
const BUILTIN_PLATFORM_BY_HASH = new Map<string, string>(
    BUILTIN_SEARCH_SOURCES.map((source) => [source.hash, source.platform]),
);

/**
 * 搜索结果列表（**当前平台 + 插件源合并展示**）。
 *
 * 设计要点：不再按「插件/平台」分标签页，而是把结果按原有顺序拼成一个列表。
 * 原因：同名歌曲在各平台都有，用户需要「一眼看到全部版本、自己挑原唱」；
 * 分标签会把人逼到先点一遍每个标签才能比较，反而藏住了最该看的东西。
 * 每首歌自身带 `platform` 字段，列表里已经有来源标注。
 *
 * ## 平台筛选（2026-11-19 用户要求改单选）
 *
 * 平台筛选器是**单选**，所以内置源的桶只保留当前那一家：否则切到酷我后，
 * 之前搜过的网易云结果仍留在 store 里，会被拼进同一个列表 —— 用户看到的就是
 * 「筛了却还是混的」。插件源（用户自己导入的搜索插件）不属于这四家平台，
 * 不受这条筛选影响，与改造前一致。
 */
function SearchResult(props: ISearchResultProps) {
    const { type, query, plugins } = props;

    const searchResults = searchResultsStore.useValue();
    const search = useSearch();
    const selectedPlatforms = searchPlatformStore.useValue();

    /** 当前类型下所有来源（内置平台按平台筛选，插件源全部保留） */
    const sources = useMemo(() => {
        const bucket = searchResults[type] ?? {};
        const entries = Object.entries(bucket);
        return entries.filter(([hash, result]) => {
            if (result === undefined) {
                return false;
            }
            /**
             * 词必须对得上：改单选后，没被选中的平台在换关键词时不会被重搜，
             * 它们的桶里留着**上一个词**的结果。切回那家时 effect 会把桶重置成
             * 加载中，但 effect 在渲染之后才跑 —— 不加这条就会先闪一帧旧结果。
             */
            const bucketQuery = (result as { query?: string })?.query;
            if (bucketQuery !== undefined && bucketQuery !== query) {
                return false;
            }
            const platform = BUILTIN_PLATFORM_BY_HASH.get(hash);
            if (platform === undefined) {
                /* 不是内置源（插件）→ 不归平台筛选管 */
                return true;
            }
            return isPlatformSelected(selectedPlatforms, platform);
        });
    }, [searchResults, type, selectedPlatforms, query]);

    /** 合并后的数据：先内置平台（网易云、QQ），再插件源，最后按相关性重排 */
    const mergedData = useMemo(() => {
        const builtin: any[] = [];
        const others: any[] = [];
        for (const [hash, result] of sources) {
            const data = (result as { data?: any[] })?.data ?? [];
            if (isBuiltinSourceHash(hash)) {
                builtin.push(...data);
            } else {
                others.push(...data);
            }
        }
        const merged = [...builtin, ...others];
        // 歌曲类结果做跨平台重排；其它类型（专辑/歌手/歌单）保持各平台原始顺序
        return type === "music" ? rankSearchResults(merged, query) : merged;
    }, [sources, query, type]);

    /** 合并后的加载状态：任一来源仍在首页加载中，整体就算加载中 */
    const mergedState = useMemo(() => {
        if (sources.length === 0) {
            return RequestStateCode.IDLE;
        }
        const states = sources.map(
            ([, result]) => (result as { state?: number })?.state ?? RequestStateCode.IDLE,
        );
        if (states.some((state) => state === RequestStateCode.PENDING_FIRST_PAGE)) {
            return RequestStateCode.PENDING_FIRST_PAGE;
        }
        if (states.some((state) => state === RequestStateCode.PENDING_REST_PAGE)) {
            return RequestStateCode.PENDING_REST_PAGE;
        }
        if (states.some((state) => state === RequestStateCode.PARTLY_DONE)) {
            return RequestStateCode.PARTLY_DONE;
        }
        if (states.every((state) => state === RequestStateCode.FINISHED)) {
            return RequestStateCode.FINISHED;
        }
        return RequestStateCode.IDLE;
    }, [sources]);

    /**
     * 搜索：关键词变化或**切换平台**时重搜本 tab。
     *
     * 平台还没落值时（`selectedPlatforms` 为空）不搜内置平台 —— 与
     * `search-view/index.tsx` 的落值 effect 配合，避免「先用兜底平台搜一遍再换一家」。
     */
    useEffect(() => {
        if (type && query && selectedPlatforms.length) {
            // 不传 pluginHash：一次把所有来源都搜了（内置平台 + 已装插件）
            search(query, 1, type);
        }
    }, [type, query, selectedPlatforms]);

    return (
        <>
            <Condition
                /*
                 * 平台还没落值时也显示加载态：此时 `sources` 是空的、`mergedState`
                 * 会被判成 IDLE，直接渲染空列表会闪一帧「没有结果」。
                 */
                condition={
                    mergedState !== RequestStateCode.PENDING_FIRST_PAGE &&
                    selectedPlatforms.length > 0
                }
                falsy={<Loading />}
            >
                <SwitchCase.Switch switch={type}>
                    <SwitchCase.Case case="music">
                        <MusicResult data={mergedData} state={mergedState} pluginHash={undefined} />
                    </SwitchCase.Case>
                    <SwitchCase.Case case="album">
                        <AlbumResult data={mergedData} state={mergedState} pluginHash={undefined} />
                    </SwitchCase.Case>
                    <SwitchCase.Case case="artist">
                        <ArtistResult data={mergedData} state={mergedState} pluginHash={undefined} />
                    </SwitchCase.Case>
                    <SwitchCase.Case case="sheet">
                        <SheetResult data={mergedData} state={mergedState} pluginHash={undefined} />
                    </SwitchCase.Case>
                </SwitchCase.Switch>
            </Condition>
        </>
    );
}

export default memo(SearchResult);
