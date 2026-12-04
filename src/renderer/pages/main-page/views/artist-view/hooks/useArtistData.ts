/**
 * @file artist-view/hooks/useArtistData.ts
 * @description
 * 歌手页取数：**平台 × 分区**两个维度各自独立地拉、各自独立地缓存。
 *
 * ```
 * slices["tx"] = { hotSongs, allSongs, nativeAlbums, ... }   ← 一个平台一片
 * slices["kw"] = { ... }
 * ```
 *
 * 页面只读「当前平台那一片」，所以：
 * - **换平台** = 换一片读 → 新平台的片是空的，绝不可能读到上一个平台的歌；
 * - **换分区** = 读同一片里的不同字段 → 互不影响，切回来不用重新拉（除非首次）。
 *
 * ## 从上一版保留下来的四件事（没有推倒重来）
 *
 * 1. **竞态守卫**：`seqRef` 升级成 `artist-request-guard` 的**按 key 发令牌**
 *    （key = `${platform}:${section}`）。单个全局 seq 已经不成立了 ——
 *    进页面时三家平台的详情是并行预取的，全局 seq 会让先回来的那家被后回来的作废，
 *    结果是某个页签永远停在「加载中」；
 * 2. **卸载守卫**：`aliveRef` 升级成守卫的 `dispose()` / `revive()`
 *    （`revive` 是为了 StrictMode / 热重载下的二次挂载）；
 * 3. **翻页状态机**：仍然复用 `artist-page.ts` 的 `mergeArtistPage` +
 *    `nextArtistState`（空页 + `hasMore: false` 是**正常结束**，`tx` 的常态）；
 * 4. **换歌手一定覆盖**：`finishHotLoad` 只吃 `detail`、拿不到旧列表，
 *    所以「上一个歌手的歌残留」在类型上就不可能发生。
 *
 * ## 为什么进页面就把三家的详情全预取
 *
 * 两个原因，缺一不可：
 * 1. 顶部页签「默认选中 `songCount` 最大的平台」需要**三家各有多少歌**，
 *    而这个数只有 `getArtistDetail` 给（`resolveArtistAllPlatforms` 的契约里没有）；
 * 2. 预取的结果本身就是「最热歌曲」分区的数据源，切平台时零等待。
 *
 * 代价是进页面多打 1~2 个请求（最多 3 个，且全都是本来就要发的那个接口），
 * 换来「不用猜默认页签」+「切页签不转圈」，值得。
 *
 * ## 分区是懒加载的
 *
 * 只有「热门」是预取的（它同时服务默认页签判定）。「全部歌曲」「专辑」要等用户
 * 真的切到那个分区才发请求 —— 只看热门的人不该为另外两个分区买单。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type {
    IRemoteAlbum,
    IRemoteArtist,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import { ARTIST_PAGE_SIZE } from "./artist-page";
import {
    findPlatformTab,
    resolveActivePlatform,
    type IArtistPlatformTab,
} from "./artist-platforms";
import {
    beginAlbumLoad,
    beginAllPage,
    beginHotLoad,
    buildArtistSectionView,
    canBeginAllPage,
    createArtistSlice,
    finishAlbumLoad,
    finishAllPage,
    finishHotLoad,
    nextArtistAllPage,
    resetAlbumSection,
    resetAllSection,
    resetHotSection,
    resolveSliceSongCount,
    type ArtistSection,
    type IArtistPlatformSlice,
    type IArtistSectionView,
} from "./artist-sections";
import {
    createArtistRequestGuard,
    type IArtistRequestGuard,
} from "./artist-request-guard";

/** 取数入参 */
export interface IUseArtistDataOptions {
    /** 平台页签（`useArtistPlatforms` 的产出；空数组表示还没解析出来） */
    tabs: readonly IArtistPlatformTab[];
    /** 用户手动选中的平台（`""` = 走默认规则：`songCount` 最大的那个） */
    pickedPlatform?: string;
    /** 歌手名（专辑去重的第二维 / 反推专辑时的 `artist`） */
    name?: string;
    /** 当前分区（决定哪一块需要懒加载） */
    section: ArtistSection;
    /** 每页条数（默认 `ARTIST_PAGE_SIZE`） */
    limit?: number;
}

/** 取数结果 */
export interface IUseArtistDataResult {
    /**
     * 当前实际生效的平台（`""` = 还没决定 / 没有可用页签）。
     *
     * 还没决定时页面应该显示「正在获取歌手信息」：默认页签要等三家的歌曲数
     * 都落地才能定，先渲染再改会让人看到页头闪一下。
     */
    activePlatform: string;
    /** 各平台的歌曲数（只含**已落地**的平台；未落地时该 key 缺失） */
    songCountByPlatform: Record<string, number | undefined>;
    /** 当前平台的视图模型（未就绪时是空视图，**不会混进别的平台的数据**） */
    view: IArtistSectionView;
    /** 「全部歌曲」翻页（幂等：并发 / 已结束 / 非法平台都会被拦掉） */
    loadMore: () => void;
    /** 重试当前平台的当前分区 */
    retry: () => void;
}

/**
 * 请求维度的 key。
 *
 * 一个平台的一个分区 = 一个独立的请求维度，令牌各记各的。
 *
 * @param platform 平台 key
 * @param section 分区
 * @returns 守卫用的 key
 */
function requestKey(platform: string, section: ArtistSection): string {
    return `${platform}:${section}`;
}

/** 空切片表（固定引用：换歌手的过渡帧里不会让下游 memo 反复失效） */
const EMPTY_SLICES: Record<string, IArtistPlatformSlice> = {};

/**
 * 歌手页取数 hook。
 *
 * @param options 取数入参
 * @returns 当前平台视图 + 翻页 / 重试
 */
export default function useArtistData(
    options: IUseArtistDataOptions,
): IUseArtistDataResult {
    const {
        tabs,
        pickedPlatform = "",
        name = "",
        section,
        limit = ARTIST_PAGE_SIZE,
    } = options;

    /** 全部平台的切片（按平台 key 索引） */
    const [slices, setSlices] = useState<Record<string, IArtistPlatformSlice>>({});
    /**
     * 切片的镜像。
     *
     * 异步回调里必须读到**最新**的切片来做闸门判断（在途标记 / 页码），
     * 而 `setSlices` 是异步生效的。上一版用 `songsRef` 解决同一个问题，这里保留这个做法。
     */
    const slicesRef = useRef<Record<string, IArtistPlatformSlice>>({});
    /** 竞态 / 卸载守卫（懒初始化：`useRef(create…)` 会每次渲染都白造一个） */
    const guardRef = useRef<IArtistRequestGuard | null>(null);
    if (!guardRef.current) {
        guardRef.current = createArtistRequestGuard();
    }
    const guard = guardRef.current;

    /** 挂载 / 卸载：卸载后任何结果都不许落地（StrictMode 二次挂载靠 `revive` 复位） */
    useEffect(() => {
        guard.revive();
        return () => {
            guard.dispose();
        };
    }, [guard]);

    /**
     * 「这批切片属于哪个歌手」的指纹：页签的组合就是它。
     *
     * ⚠️ 这一层是**换歌手必须清空**的落点。路由是同一个 `/main/artist/:platform/:id`，
     * 换歌手只改参数，组件不会重新挂载 —— 不做这件事的话，上一版的
     * 「周杰伦（`tx`）」切片会被当成「五月天（`tx`）」的首屏数据，
     * 用户点另一个歌手会先看到前一个人的歌单和列表。
     *
     * 改造前用 `loadedKey` 只挡住「详情」这一个字段；现在切片有三个分区，
     * 只能整体作废。
     */
    const identity = useMemo(
        () => tabs.map((tab) => `${tab.platform}:${tab.id}`).join("|"),
        [tabs],
    );
    /** 当前 state 里的切片属于哪个指纹 */
    const [sliceIdentity, setSliceIdentity] = useState(identity);
    const identityMatched = sliceIdentity === identity;
    if (!identityMatched) {
        /**
         * 换歌手：在**渲染期**同步作废旧切片。
         *
         * 之所以不等 effect：`setSlices` 是异步的，等它生效的那一帧里
         * `slices[activePlatform]` 还是上一个歌手的，页面会闪一下别人的歌。
         * 这里做三件事：
         * 1. 把镜像（`slicesRef`，异步回调的闸门依据）立刻清空；
         * 2. 作废**在途请求**（上一个歌手的响应即使晚到也不许落进新切片）；
         * 3. 本帧就按「空切片」渲染（见下方的 `activeSlices`），旧数据一次都不露面。
         */
        slicesRef.current = {};
        guard.invalidate();
        setSliceIdentity(identity);
        setSlices({});
    }

    /**
     * 改一片切片。
     *
     * `updater` 返回**同一个引用**表示「不需要变」（比如闸门判定为不允许开始），
     * 此时直接跳过 `setState`，避免一次无意义的渲染。
     *
     * @param platform 平台 key
     * @param updater 切片变换
     */
    const updateSlice = useCallback(
        (
            platform: string,
            updater: (slice: IArtistPlatformSlice) => IArtistPlatformSlice,
        ): void => {
            const current = slicesRef.current[platform] ?? createArtistSlice(platform);
            const next = updater(current);
            if (next === current) {
                return;
            }
            slicesRef.current = { ...slicesRef.current, [platform]: next };
            setSlices(slicesRef.current);
        },
        [],
    );

    /** 指纹对不上时对外一律当成「一片都没有」（旧歌手的切片绝不交出去） */
    const activeSlices = identityMatched ? slices : EMPTY_SLICES;

    /** 拉某个平台的最热歌曲（= 首屏详情） */
    const loadHot = useCallback(
        (platform: SheetPlatform, id: string): void => {
            const key = requestKey(platform, "hot");
            const token = guard.claim(key);
            let started = false;
            updateSlice(platform, (slice) => {
                const next = beginHotLoad(slice);
                // 已经在拉了：`beginHotLoad` 原样返回，这里据此拦掉重复请求
                started = next !== slice;
                return next;
            });
            if (!started) {
                return;
            }

            void (async () => {
                let detail: IRemoteArtist | null = null;
                try {
                    detail = await PlatformAdapter.getArtistDetail(platform, id, limit);
                } catch (error) {
                    // 契约是「失败返回空歌手、不抛错」，这里只兜桥没装好之类的意外
                    console.warn(
                        `[artist-view] 拉取歌手详情失败（platform=${platform} id=${id}）`,
                        error,
                    );
                    detail = null;
                }

                if (!guard.accept(key, token)) {
                    // 期间换平台 / 卸载 / 又发了一轮：这批数据属于旧视图
                    return;
                }
                updateSlice(platform, (slice) => finishHotLoad(slice, detail));
            })();
        },
        [guard, limit, updateSlice],
    );

    /** 拉某个平台「全部歌曲」的下一页 */
    const loadAllPage = useCallback(
        (platform: SheetPlatform, id: string): void => {
            const current = slicesRef.current[platform] ?? createArtistSlice(platform);
            if (!canBeginAllPage(current)) {
                return;
            }
            // 页码在 `nextArtistAllPage` / `beginAllPage` 内部自增，调用方拿不到「随便传页码」的口子
            const page = nextArtistAllPage(current);
            const key = requestKey(platform, "all");
            const token = guard.claim(key);
            let started = false;
            updateSlice(platform, (slice) => {
                const next = beginAllPage(slice);
                started = next !== slice;
                return next;
            });
            if (!started) {
                return;
            }

            void (async () => {
                let pageResult: { songs: IRemoteSong[]; hasMore: boolean } | null = null;
                try {
                    pageResult = await PlatformAdapter.getArtistSongs(
                        platform,
                        id,
                        page,
                        limit,
                    );
                } catch (error) {
                    console.warn(
                        `[artist-view] 拉取歌手歌曲失败（platform=${platform} id=${id} page=${page}）`,
                        error,
                    );
                    pageResult = null;
                }

                if (!guard.accept(key, token)) {
                    return;
                }
                // 空页 / 失败都收敛到 FINISHED（「尽力而为，能读多少算多少」）
                updateSlice(platform, (slice) => finishAllPage(slice, pageResult));
            })();
        },
        [guard, limit, updateSlice],
    );

    /** 拉某个平台的专辑列表（`tx` 恒为空，展示层会降级成「从歌曲反推」） */
    const loadAlbums = useCallback(
        (platform: SheetPlatform, id: string): void => {
            const key = requestKey(platform, "albums");
            const token = guard.claim(key);
            let started = false;
            updateSlice(platform, (slice) => {
                const next = beginAlbumLoad(slice);
                started = next !== slice;
                return next;
            });
            if (!started) {
                return;
            }

            void (async () => {
                let albums: IRemoteAlbum[] | null = null;
                try {
                    albums = await PlatformAdapter.getArtistAlbums(platform, id);
                } catch (error) {
                    console.warn(
                        `[artist-view] 拉取歌手专辑失败（platform=${platform} id=${id}）`,
                        error,
                    );
                    albums = null;
                }

                if (!guard.accept(key, token)) {
                    return;
                }
                updateSlice(platform, (slice) => finishAlbumLoad(slice, albums));
            })();
        },
        [guard, updateSlice],
    );

    /**
     * 预取：每个页签的热门歌曲各拉一次。
     *
     * 闸门读的是 `slicesRef`（同步），所以 StrictMode 下 effect 跑两次也只会发一轮请求。
     */
    useEffect(() => {
        for (const tab of tabs) {
            const slice = slicesRef.current[tab.platform];
            // `IDLE` 才拉；`PENDING`（在途）与 `FINISHED`（已落地，含失败）一律跳过
            if (slice && slice.hotState !== RequestStateCode.IDLE) {
                continue;
            }
            loadHot(tab.platform, tab.id);
        }
    }, [tabs, loadHot]);

    /** 各平台歌曲数（只含已落地的） */
    const songCountByPlatform = useMemo(() => {
        const counts: Record<string, number | undefined> = {};
        for (const platform of Object.keys(activeSlices)) {
            const count = resolveSliceSongCount(activeSlices[platform]);
            if (typeof count === "number") {
                counts[platform] = count;
            }
        }
        return counts;
    }, [activeSlices]);

    /** 当前生效平台（用户选过的优先；还没全部落地时为 `""`） */
    const activePlatform = useMemo(
        () => resolveActivePlatform(tabs, songCountByPlatform, pickedPlatform),
        [tabs, songCountByPlatform, pickedPlatform],
    );

    /** 当前平台的页签（拿 id 发请求用） */
    const activeTab = useMemo(
        () => findPlatformTab(tabs, activePlatform),
        [tabs, activePlatform],
    );

    /**
     * 分区懒加载：切到哪个分区才拉哪个。
     *
     * 闸门同样读 `slicesRef`，所以「切走再切回来」不会重新拉
     * （状态已经不是 `IDLE` 了）—— 这正是「切回来不用重新拉，除非是首次」。
     */
    useEffect(() => {
        if (!activeTab) {
            return;
        }
        const slice = slicesRef.current[activeTab.platform];
        if (section === "hot") {
            if (!slice || slice.hotState === RequestStateCode.IDLE) {
                loadHot(activeTab.platform, activeTab.id);
            }
            return;
        }
        if (section === "all") {
            if (!slice || slice.allState === RequestStateCode.IDLE) {
                loadAllPage(activeTab.platform, activeTab.id);
            }
            return;
        }
        if (!slice || slice.albumState === RequestStateCode.IDLE) {
            loadAlbums(activeTab.platform, activeTab.id);
        }
    }, [activeTab, section, loadHot, loadAllPage, loadAlbums]);

    /** 「全部歌曲」翻页 */
    const loadMore = useCallback((): void => {
        if (!activeTab) {
            return;
        }
        loadAllPage(activeTab.platform, activeTab.id);
    }, [activeTab, loadAllPage]);

    /**
     * 重试当前分区。
     *
     * 先把这一分区退回 `IDLE`（全部歌曲连页码一起归零，否则会接着上一轮的页码翻），
     * 再立刻发一轮 —— `updateSlice` 是同步写镜像的，所以紧接着的闸门判断能读到新状态。
     */
    const retry = useCallback((): void => {
        if (!activeTab) {
            return;
        }
        const platform = activeTab.platform;
        if (section === "hot") {
            updateSlice(platform, resetHotSection);
            loadHot(platform, activeTab.id);
            return;
        }
        if (section === "all") {
            updateSlice(platform, resetAllSection);
            loadAllPage(platform, activeTab.id);
            return;
        }
        updateSlice(platform, resetAlbumSection);
        loadAlbums(platform, activeTab.id);
    }, [activeTab, section, updateSlice, loadHot, loadAllPage, loadAlbums]);

    /** 当前平台的视图模型（片不存在时是「首屏加载中」的空视图） */
    const currentSlice = activePlatform ? activeSlices[activePlatform] : undefined;
    const view = useMemo(
        () => buildArtistSectionView(currentSlice, name),
        [currentSlice, name],
    );

    return {
        activePlatform,
        songCountByPlatform,
        view,
        loadMore,
        retry,
    };
}
