import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type {
    IRemoteSheetBrief,
    ISheetSquarePage,
    ISheetTagGroup,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";
import SvgAsset from "@/renderer/components/SvgAsset";
import BrandLoading from "@/renderer/components/BrandLoading";
import PlatformCoverBadge from "@renderer/components/PlatformCoverBadge";
import PlatformFilterBar from "@renderer/components/PlatformFilterBar";
import { formatPlayCount, formatSongCount } from "./format-count";
import {
    countTags,

    flattenTagIds,
    pickDefaultTagId,
    resolveTagId,
} from "./tag-preference";
import {
    readPageMemory,
    usePageStateMemory,
    writePageMemory,
} from "@renderer/core/navigation/navigation-hierarchy";
import "./index.scss";

/**
 * 歌单漫游（本页原名「热门歌单」，已改名并改造成多平台歌单广场）
 *
 * 交互链路：**选平台 → 拉该平台的分类筛选器 → 选分类 → 拉该分类下的歌单**。
 *
 * 和改造前的区别：
 * - 旧版一次性调 `getRecommendPlaylists(50)`（固定网易云推荐流），没有平台与分类概念；
 * - 新版走 `PlatformAdapter.getSheetTags(platform)` + `getSheetSquare(platform, { tagId, page })`，
 *   四个平台（wy / tx / kg / kw）并排，各自拉自己的歌单广场分类。
 *
 * 两个接口都是**失败不抛错**的（tags 回 `[]`、列表回空页），所以：
 * - 拿不到分类 → 显示「该平台暂未开放歌单分类」；
 * - 拿不到歌单 → 显示「这个分类下暂时没有歌单」，而不是整页报错。
 */

/** 平台分页顺序（固定：网易云 → QQ音乐 → 酷狗 → 酷我） */
const PLATFORM_TABS: readonly SheetPlatform[] = ["wy", "tx", "kg", "kw"];

/** 默认选中的平台 */
const DEFAULT_PLATFORM: SheetPlatform = "wy";

/** 首屏与每次「加载更多」的条数（适配器会按平台上限再钳一次） */
const PAGE_SIZE = 30;


/**
 * 单个平台的本地缓存。
 *
 * 目的是「切回来不重复请求」：分类（tags）与已加载的列表都存一份，
 * 平台上下来回切时直接还原内存，不发 IPC。
 */
interface IPlatformCache {
    /** 该平台的分类分组（拿到过就不再请求，除非点刷新） */
    tagGroups: ISheetTagGroup[];
    /** 当前选中的标签 id（空串 = 该平台没有可用分类） */
    activeTagId: string;
    /** 已加载的歌单（首屏 + 追加） */
    sheets: IRemoteSheetBrief[];
    /** 已加载到第几页（从 1 开始；0 表示还没成功加载过） */
    page: number;
    /** 平台是否还有下一页 */
    hasMore: boolean;
    /** 平台声明的该分类总数（拿不到时为 undefined，此时只能看 hasMore） */
    total?: number;
}

/** 切平台 / 刷新的可选项 */
interface IEnsureOptions {
    /** 忽略缓存重新请求（刷新用） */
    force?: boolean;
    /** 重新选分类时优先保留的标签 id（刷新时留在原分类） */
    preferredTagId?: string;
}

/** 歌单唯一键（跨页去重与 React key 共用） */
function sheetKey(item: IRemoteSheetBrief): string {
    return `${item.platform}-${item.id}`;
}

/** 追加时按唯一键去重（平台的页码换算不严格，偶尔会有一两条跨页重复） */
function mergeSheets(
    existing: IRemoteSheetBrief[],
    incoming: IRemoteSheetBrief[],
): IRemoteSheetBrief[] {
    const seen = new Set(existing.map((item) => sheetKey(item)));
    const merged = existing.slice();
    for (const item of incoming) {
        const key = sheetKey(item);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        merged.push(item);
    }
    return merged;
}

/**
 * 缓存自检：缓存里的 `activeTagId` 必须能在**同一份** `tagGroups` 里找到。
 *
 * 为什么需要：分类顺序/集合会随平台改版漂移（例如适配器把「专区」组从第 0 位挪到末尾，
 * 见 `dbff4ec`）。一旦 `activeTagId` 指向一个已经不在列表里的标签，请求照样能发出去
 * （id 还有效），但 chips 区找不到对应项 —— 高亮消失、用户以为选中态丢了。
 * 这种缓存直接判定为不可用，宁可多发一次请求从头拉，也不要还原出一屏没有选中项的界面。
 *
 * @param cache 待校验的缓存
 * @returns 是否可以安全还原
 */
function isCacheConsistent(cache: IPlatformCache): boolean {
    if (!cache.activeTagId) {
        // 没有选中标签：只有「该平台确实一个标签都没有」才算一致
        return countTags(cache.tagGroups) === 0;
    }
    return cache.tagGroups.some((group) =>
        group.tags.some((tag) => tag.id === cache.activeTagId),
    );
}

/**
 * 首屏自动跳过的最大次数。
 *
 * 只在**平台初始化 / 切平台**时启用（`loadFirstAvailable` 的唯一调用点），刷新与翻页都不跳过。
 *
 * 为什么是 3 而不是更大：适配器在「该分类真的没歌单」和「这次请求失败了」两种情况下
 * 返回的形状**完全一样**（`{ sheets: [], hasMore: false }`，契约里没有 error 字段），
 * UI 无从区分。网络抖一下就会静默连跳 N 个标签、白烧 N 次请求，最后仍然落到空态。
 * 所以取个小值（3）够逃出「首个标签是空分类」这种已实测的情况，跳完仍全空就老实显示空态。
 *
 * 这条分支**不是热路径**：真接口实测四家默认落点全部有数据，一次都不会触发——
 * wy `全部` total 690 / tx `全部`(10000000) 11616 / kw `流行`(393) 573118 / kg 伪标签 600。
 * 它只是「平台把空分类排到组首」时的兜底。顺带记一笔 kw「主题」组的实测分布：
 * 17 个标签里只有最后那个「轻音助眠」是 0，组首「短视频」是 10497，所以即使名字偏好
 * 一个都没命中、回落到「第一组第一项」，kw 也不会再踩空 —— 这也是不必往名字优先级里
 * 加「主题」组标签的原因（「恰好第一组」和「有数据」没有因果关系）。
 */
const AUTO_SKIP_LIMIT = 3;

/**
 * 一次歌单广场请求（首屏与「加载更多」共用）。
 *
 * 接口失败本身就是「空页 + `hasMore:false`」的契约（`ea4a57f`），
 * 这里的 try/catch 只兜 bridge 缺失之类的意外，保证外部表现统一是空页，
 * 也保证两个调用点（首屏 / 翻页）的失败语义完全一致。
 *
 * @param target 平台
 * @param tagId 标签 id
 * @param page 页码（1-based）
 * @returns 一页歌单摘要
 */
async function requestSquare(
    target: SheetPlatform,
    tagId: string,
    page: number,
): Promise<ISheetSquarePage> {
    try {
        return await PlatformAdapter.getSheetSquare(target, {
            tagId,
            page,
            limit: PAGE_SIZE,
        });
    } catch {
        return { sheets: [], hasMore: false };
    }
}

/** 每个平台的分类筛选记忆键（平台之间互不串味） */
function recommendTagMemoryKey(platform: string): string {
    return `recommend-sheets:tag:${platform}`;
}

export default function RecommendSheetsView() {
    const navigate = useNavigate();

    /**
     * 当前平台（只驱动 tab 选中态；数据由 ensurePlatform 按 target 拉）
     *
     * 会话级记忆：从本页点进歌单详情再返回，tab 仍停在原来的平台。
     */
    const [platform, setPlatform] = usePageStateMemory<SheetPlatform>(
        "recommend-sheets:platform",
        DEFAULT_PLATFORM,
    );
    /** 当前平台的分类分组 */
    const [tagGroups, setTagGroups] = useState<ISheetTagGroup[]>([]);
    /** 当前选中的标签 id */
    const [activeTagId, setActiveTagId] = useState<string>("");
    /** 已加载的歌单（首屏 + 追加） */
    const [sheets, setSheets] = useState<IRemoteSheetBrief[]>([]);
    /** 已加载页数（0 = 还没成功加载过） */
    const [page, setPage] = useState(0);
    /** 是否还有下一页 */
    const [hasMore, setHasMore] = useState(false);
    /** 平台声明的总数 */
    const [total, setTotal] = useState<number | undefined>(undefined);
    /** 分类分组是否在飞 */
    const [tagsLoading, setTagsLoading] = useState(true);
    /** 首屏列表是否在飞（决定骨架 / 占位） */
    const [listLoading, setListLoading] = useState(true);
    /** 「加载更多」是否在飞 */
    const [loadingMore, setLoadingMore] = useState(false);

    /** 每个平台一份缓存（Map 存在 ref 里，改它不触发重渲染） */
    const cacheRef = useRef<Map<SheetPlatform, IPlatformCache>>(new Map());
    /** 竞态序号：切平台 / 切分类 / 刷新都会 ++，晚到的旧响应直接丢弃 */
    const seqRef = useRef(0);

    /**
     * 把缓存整块铺回各 state（切回已加载过的平台走这条路，零请求）。
     *
     * @param cache 目标平台的缓存
     */
    const applyCache = (cache: IPlatformCache) => {
        setTagGroups(cache.tagGroups);
        setActiveTagId(cache.activeTagId);
        setSheets(cache.sheets);
        setPage(cache.page);
        setHasMore(cache.hasMore);
        setTotal(cache.total);
        setTagsLoading(false);
        setListLoading(false);
        setLoadingMore(false);
    };

    /**
     * 拉某个标签的**第一页**并替换整个列表（首屏 / 切分类 / 刷新共用）。
     *
     * @param target 平台
     * @param tagId 标签 id
     * @param seq 竞态序号（调用方已 ++，只有它仍是最新才允许落地）
     */
    const loadFirstPage = async (
        target: SheetPlatform,
        tagId: string,
        seq: number,
    ): Promise<ISheetSquarePage | null> => {
        setListLoading(true);
        setLoadingMore(false);
        setSheets([]);
        setPage(0);
        setHasMore(false);
        setTotal(undefined);

        const result = await requestSquare(target, tagId, 1);
        if (seq !== seqRef.current) {
            // 期间切了平台 / 分类：这批数据属于旧视图，直接丢弃
            return null;
        }

        setListLoading(false);
        setSheets(result.sheets);
        setPage(1);
        setHasMore(result.hasMore);
        setTotal(result.total);

        // 写回缓存（同一平台且标签没被换掉才写，避免把旧标签的数据盖上去）
        const cache = cacheRef.current.get(target);
        if (cache && cache.activeTagId === tagId) {
            cache.sheets = result.sheets;
            cache.page = 1;
            cache.hasMore = result.hasMore;
            cache.total = result.total;
        }

        return result;
    };

    /**
     * 首屏自动选标签：从 `startTagId` 起沿阅读顺序试，**跳过空分类**。
     *
     * 为什么需要：平台的分类里存在「点了什么都没有」的标签（酷我「专区」组 12 个标签
     * 的 total 都是 0，而它正好排在第一组）。如果默认就落在这种标签上，用户一进页面
     * 看到的是空列表，会以为功能坏了。这里最多试 `AUTO_SKIP_LIMIT` 个，试到有数据为止。
     *
     * 用户**手动**点分类时不走这里（他点哪个就看哪个，空就空）。
     *
     * @param target 平台
     * @param groups 分类分组
     * @param startTagId 首选标签（已按平台名字偏好挑过）
     * @param seq 竞态序号
     */
    const loadFirstAvailable = async (
        target: SheetPlatform,
        groups: ISheetTagGroup[],
        startTagId: string,
        seq: number,
    ): Promise<void> => {
        const candidates = flattenTagIds(groups);
        const start = Math.max(0, candidates.indexOf(startTagId));
        const end = Math.min(candidates.length, start + AUTO_SKIP_LIMIT);
        for (let index = start; index < end; index += 1) {
            const result = await loadFirstPage(target, candidates[index], seq);
            if (seq !== seqRef.current || !result) {
                return;
            }
            if (result.sheets.length > 0) {
                if (candidates[index] !== startTagId) {
                    setActiveTagId(candidates[index]);
                }
                // `loadFirstPage` 只给「当前标签」写缓存，跳过时标签已变，这里补写一次
                const cache = cacheRef.current.get(target);
                if (cache) {
                    cache.activeTagId = candidates[index];
                    cache.sheets = result.sheets;
                    cache.page = 1;
                    cache.hasMore = result.hasMore;
                    cache.total = result.total;
                }
                return;
            }
        }
        // 连续这么多个都空：保持首选标签，交给「该分类暂无歌单」的空态文案
    };

    /**
     * 切到某个平台：有缓存就直接还原，没缓存才拉「分类 + 首屏」。
     *
     * @param target 目标平台
     * @param options 刷新 / 保留标签等选项
     */
    const ensurePlatform = async (target: SheetPlatform, options: IEnsureOptions = {}) => {
        const cached = cacheRef.current.get(target);
        if (!options.force && cached && isCacheConsistent(cached)) {
            // 还原缓存也要作废在飞请求：否则上一个平台的响应会盖掉刚还原的数据
            seqRef.current += 1;
            applyCache(cached);
            return;
        }
        if (cached && !isCacheConsistent(cached)) {
            // 缓存自检没过（分类结构变了）：丢掉它，下面从头拉一遍
            cacheRef.current.delete(target);
        }

        const seq = (seqRef.current += 1);
        setTagsLoading(true);
        setListLoading(true);
        setLoadingMore(false);
        setTagGroups([]);
        setActiveTagId("");
        setSheets([]);
        setPage(0);
        setHasMore(false);
        setTotal(undefined);

        let groups: ISheetTagGroup[] = [];
        try {
            groups = (await PlatformAdapter.getSheetTags(target)) ?? [];
        } catch {
            // 同 loadFirstPage：接口不抛错，这里兜底 bridge 缺失
            groups = [];
        }
        if (seq !== seqRef.current) {
            return;
        }
        setTagsLoading(false);

        const preferredByUser = options.preferredTagId ?? "";
        // 用户/刷新指定 → 严格按它；否则按名字偏好自动挑（`pickDefaultTagId`）
        const tagId = preferredByUser
            ? resolveTagId(groups, preferredByUser)
            : pickDefaultTagId(groups);
        cacheRef.current.set(target, {
            tagGroups: groups,
            activeTagId: tagId,
            sheets: [],
            page: 0,
            hasMore: false,
            total: undefined,
        });
        setTagGroups(groups);
        setActiveTagId(tagId);

        if (!tagId) {
            // 该平台没有分类：分类区显示提示，列表区不加载
            setListLoading(false);
            return;
        }
        if (preferredByUser) {
            // 刷新 / 还原：用户已经在某个分类上，不要擅自跳走
            await loadFirstPage(target, tagId, seq);
            return;
        }
        await loadFirstAvailable(target, groups, tagId, seq);
    };

    /**
     * 首屏要加载的「平台 + 分类」：取恢复出来的记忆值。
     *
     * 只固定一次（ref），不能把 `platform` / `activeTagId` 放进依赖 ——
     * 否则每次切 tab 都会重跑一遍，和 handleSwitchPlatform 重复发请求。
     */
    const initialPlatformRef = useRef(platform);
    const initialTagIdRef = useRef(readPageMemory<string>(recommendTagMemoryKey(platform)) ?? "");

    useEffect(() => {
        // 首屏只初始化一次；后续平台切换全部由 handleSwitchPlatform 驱动，
        // 不放在 effect 里，这样「切回已加载过的平台」才能走缓存、零请求
        void ensurePlatform(
            initialPlatformRef.current,
            initialTagIdRef.current
                ? { preferredTagId: initialTagIdRef.current }
                : {},
        );
    }, []);

    /**
     * 记住当前分类筛选（按平台分开存）。
     *
     * 从二级页（歌单详情 / 歌手页）返回时页面重新挂载，靠它把分类 tab 还原；
     * 平台结构变了、旧标签不存在时 `resolveTagId` 会自动回落到默认分类，不会卡空列表。
     */
    useEffect(() => {
        if (!activeTagId) {
            return;
        }
        /**
         * 只在「当前平台的分类列表里确实有这个标签」时记录。
         *
         * 不然切平台的那一帧会把上一家的 tagId 写进新平台的记忆键，
         * 下次进来虽是安全回落（`resolveTagId`），但记录本身已经失真。
         */
        if (!flattenTagIds(tagGroups).includes(activeTagId)) {
            return;
        }
        writePageMemory(recommendTagMemoryKey(platform), activeTagId);
    }, [platform, activeTagId, tagGroups]);

    /** 切平台：清空分类与列表，再从缓存 / 网络取该平台的数据 */
    const handleSwitchPlatform = (next: SheetPlatform) => {
        if (next === platform) {
            return;
        }
        setPlatform(next);
        void ensurePlatform(next);
    };

    /** 切分类：点同一个标签不重复请求 */
    const handleSelectTag = (tagId: string) => {
        if (tagId === activeTagId) {
            return;
        }
        const seq = (seqRef.current += 1);
        setActiveTagId(tagId);

        // 先把缓存里的「当前分类」切过去，这样加载过程中切平台再切回来是对的
        const cache = cacheRef.current.get(platform);
        if (cache) {
            cache.activeTagId = tagId;
            cache.sheets = [];
            cache.page = 0;
            cache.hasMore = false;
            cache.total = undefined;
        }
        void loadFirstPage(platform, tagId, seq);
    };

    /** 刷新：清掉当前平台的缓存，重新拉分类 + 首屏（尽量留在原分类） */
    const handleRefresh = () => {
        if (tagsLoading || listLoading || loadingMore) {
            return;
        }
        const preferredTagId = cacheRef.current.get(platform)?.activeTagId ?? activeTagId;
        cacheRef.current.delete(platform);
        void ensurePlatform(platform, { force: true, preferredTagId });
    };

    /** 加载更多：追加一页（晚到的旧响应按 seq 丢弃） */
    const handleLoadMore = async () => {
        if (loadingMore || listLoading || !hasMore || !activeTagId) {
            return;
        }
        const target = platform;
        const tagId = activeTagId;
        const nextPage = page + 1;
        // 这里**不自增** seq：自增会作废正在进行的首屏请求，只用当前值判断是否过期
        const seq = seqRef.current;

        setLoadingMore(true);
        const result = await requestSquare(target, tagId, nextPage);
        if (seq !== seqRef.current) {
            // 期间切了平台 / 分类：这批数据属于旧视图，直接丢弃
            return;
        }

        const merged = mergeSheets(sheets, result.sheets);
        setLoadingMore(false);
        setSheets(merged);
        setPage(nextPage);
        setHasMore(result.hasMore);
        if (result.total !== undefined) {
            setTotal(result.total);
        }

        const cache = cacheRef.current.get(target);
        if (cache && cache.activeTagId === tagId) {
            cache.sheets = merged;
            cache.page = nextPage;
            cache.hasMore = result.hasMore;
            if (result.total !== undefined) {
                cache.total = result.total;
            }
        }
    };

    /** 打开歌单：复用在线歌单详情页（路由与 state 形状保持改造前的样子） */
    const openSheet = (item: IRemoteSheetBrief) => {
        navigate(`/main/musicsheet/${item.platform}/${encodeURIComponent(item.id)}`, {
            state: {
                usr: {
                    sheetItem: {
                        platform: item.platform,
                        id: item.id,
                        title: item.title,
                        artwork: item.artwork,
                        description: item.description,
                    },
                },
            },
        });
    };

    /**
     * 标题右侧的数量文案。
     *
     * 「共 N 个歌单」只在 N 可信时说。`total` 是平台**声明**的总数，可能远大于真实可分页
     * 深度（实测 kw 某分类 total 57 万+，但平台翻到某个深度就返回空页；适配器的 `hasMore`
     * 已按「本页为空 ⇒ false」兜底）。此时若继续说「共 573118 个歌单」，会和底部同时出现的
     * 「已经没有更多了」自相矛盾。所以：已经到底、且实际条数明显少于声明值，就改说
     * 「已加载 N 个歌单」——只说能兑现的数字。
     */
    const totalTrusted = total !== undefined && (hasMore || sheets.length >= total);
    const countText = tagsLoading
        ? "正在获取分类…"
        : listLoading
            ? "正在获取歌单…"
            : totalTrusted
                ? `共 ${total} 个歌单`
                : sheets.length > 0
                    ? `已加载 ${sheets.length} 个歌单`
                    : "";

    /** 该平台确实没有可用分类（不是还在加载）：分组为空或所有分组都没标签 */
    const tagsEmpty = !tagsLoading && !activeTagId;
    /** 列表为空且已经加载完（接口失败与真空合并成一句提示） */
    const listEmpty = !listLoading && !tagsLoading && sheets.length === 0 && !!activeTagId;
    /**
     * 标签总数 + 是否渲染标签行。
     *
     * 只有一个标签时**不渲染标签行**：酷狗只给了一个伪标签「推荐歌单」，渲染成一个
     * 孤零零的 chip 会让用户以为分类加载失败；改成一句说明反而更清楚。
     * 别的平台万一也只有单个分类，同样按这个规则处理（说明文案里带上分类名）。
     */
    /** 底部哨兵：进入视口即自动加载下一页 */
    const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
    /** 是否显示「回到顶部」浮动按钮 */
    const [showBackTop, setShowBackTop] = useState(false);

    /**
     * 滚动到底自动加载。
     *
     * 用 IntersectionObserver 而不是监听 scroll：后者要在每次滚动时算 scrollHeight，
     * 而这里的网格是响应式的、高度随时在变，容易算错触发时机。
     * root 必须指定成 `#page-container`（真正的滚动容器），不指定就会用视口，
     * 导致哨兵在「页面尚未滚到它」时就判定可见、一进页面连拉好几页。
     */
    /**
     * 把最新的 `handleLoadMore` 存进 ref。
     *
     * effect 只在挂载时注册一次观察器（否则每次渲染都会 disconnect + observe，
     * 而新的观察器会立刻再触发一次「可见」，等于每次渲染都发请求）。
     * 但 handler 依赖一堆 state，不能进 deps，所以用 ref 转发。
     */
    const loadMoreHandlerRef = useRef<(() => void) | null>(null);
    loadMoreHandlerRef.current = () => {
        void handleLoadMore();
    };

    useEffect(() => {
        const sentinel = loadMoreSentinelRef.current;
        const page = document.querySelector("#page-container");
        if (!sentinel || !page) {
            return;
        }
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    loadMoreHandlerRef.current?.();
                }
            },
            { root: page, rootMargin: "240px 0px" },
        );
        observer.observe(sentinel);
        return () => observer.disconnect();
    }, []);

    /** 「回到顶部」按钮：滚过一屏才出现 */
    useEffect(() => {
        const page = document.querySelector("#page-container");
        if (!page) {
            return;
        }
        const onScroll = () => {
            setShowBackTop(page.scrollTop > 600);
        };
        onScroll();
        page.addEventListener("scroll", onScroll, { passive: true });
        return () => page.removeEventListener("scroll", onScroll);
    }, []);

    const tagCount = countTags(tagGroups);
    const showTagRows = !tagsLoading && tagCount > 1;
    return (
        <div id="page-container" className="page-container recommend-sheets-container">
            <header className="recommend-sheets--header">
                <div className="recommend-sheets--title-block">
                    <h1 className="wj-t-title2">歌单漫游</h1>
                </div>
                <div className="recommend-sheets--header-right">
                    {countText ? (
                        <span className="recommend-sheets--count">{countText}</span>
                    ) : null}
                    <button
                        type="button"
                        className="recommend-sheets--refresh"
                        onClick={handleRefresh}
                        disabled={tagsLoading || listLoading || loadingMore}
                    >
                        {tagsLoading || listLoading ? (
                            <BrandLoading size={14} label="刷新中" />
                        ) : null}
                        <span>{tagsLoading || listLoading ? "加载中" : "刷新"}</span>
                    </button>
                </div>
            </header>

            {/* 平台筛选：与首页同款（原生 icon + 弹簧放大，四家单选，无「全部」） */}
            <PlatformFilterBar
                platforms={PLATFORM_TABS}
                selected={[platform]}
                onChange={(next) => handleSwitchPlatform(next as SheetPlatform)}
                ariaLabel="歌单平台"
            />

            {/* 分类筛选器：分组标题 + 标签 chips（多组、可换行） */}
            <section className="recommend-sheets--tags" aria-label="歌单分类">
                {tagsLoading ? (
                    <div className="recommend-sheets--tags-hint">正在获取歌单分类…</div>
                ) : null}
                {tagsEmpty ? (
                    <div className="recommend-sheets--tags-hint">该平台暂未开放歌单分类</div>
                ) : null}
                {showTagRows
                    ? tagGroups.map((group) => (
                        <div className="recommend-sheets--tag-row" key={group.id}>
                            <span className="recommend-sheets--tag-group">{group.name}</span>
                            <div className="recommend-sheets--tag-list">
                                {group.tags.map((tag) => (
                                    <button
                                        key={tag.id}
                                        type="button"
                                        className={`recommend-sheets--tag${
                                            tag.id === activeTagId ? " is-active" : ""
                                        }`}
                                        onClick={() => handleSelectTag(tag.id)}
                                    >
                                        {tag.name}
                                    </button>
                                ))}
                            </div>
                        </div>
                    ))
                    : null}
            </section>

            {listLoading ? (
                <div className="recommend-sheets--placeholder">正在加载歌单…</div>
            ) : null}

            {listEmpty ? (
                <div className="recommend-sheets--placeholder">
                    这个分类下暂时没有拿到歌单，换一个分类或点右上角刷新试试
                </div>
            ) : null}

            <div className="recommend-sheets--grid">
                {sheets.map((item) => {
                    const playCountText = formatPlayCount(item.playCount);
                    const songCountText = formatSongCount(item.songCount);
                    return (
                        <button
                            key={sheetKey(item)}
                            type="button"
                            className="recommend-sheet-card"
                            onClick={() => openSheet(item)}
                            title={item.title}
                        >
                            <div className="recommend-sheet-card--cover">
                                {item.artwork ? (
                                    <img src={item.artwork} alt="" loading="lazy" />
                                ) : (
                                    <div className="recommend-sheet-card--cover-fallback">
                                        <SvgAsset iconName="musical-note" />
                                    </div>
                                )}
                                {/* 封面右上角：来源平台原生 icon（歌曲卡 / 专辑卡同一套角标） */}
                                <PlatformCoverBadge platform={item.platform} />
                            </div>
                            <span className="recommend-sheet-card--title">{item.title}</span>
                            {/*
                             * 副信息行**始终渲染**（内容为空时靠 `min-height` 占位）：
                             * 有的歌单拿不到播放量 / 歌曲数，条件渲染会让那张卡比同排矮一行。
                             */}
                            <div className="recommend-sheet-card--meta">
                                {playCountText ? (
                                    <span className="recommend-sheet-card--meta-item">
                                        播放 {playCountText}
                                    </span>
                                ) : null}
                                {songCountText ? (
                                    <span className="recommend-sheet-card--meta-item">
                                        {songCountText}
                                    </span>
                                ) : null}
                            </div>
                        </button>
                    );
                })}
            </div>

            {/*
             * 滚动到底自动加载：放一个 1px 的哨兵，IntersectionObserver 看到它就拉下一页。
             * 不再有「加载更多」按钮（用户要求去掉）。
             */}
            <div
                ref={loadMoreSentinelRef}
                className="recommend-sheets--sentinel"
                aria-hidden="true"
            ></div>

            {loadingMore ? (
                <div className="recommend-sheets--footer-hint">正在加载更多…</div>
            ) : null}
            {!hasMore && sheets.length > 0 && !listLoading ? (
                <div className="recommend-sheets--footer-hint recommend-sheets--footer-hint-end">
                    已经到底了
                </div>
            ) : null}

            {showBackTop ? (
                <button
                    type="button"
                    className="recommend-sheets--back-top"
                    title="回到顶部"
                    onClick={() => {
                        const page = document.querySelector("#page-container");
                        page?.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                >
                    <SvgAsset iconName="chevron-double-up" />
                </button>
            ) : null}
        </div>
    );
}
