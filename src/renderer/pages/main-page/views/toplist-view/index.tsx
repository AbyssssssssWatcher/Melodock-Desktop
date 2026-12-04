import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSheet, SheetPlatform } from "@shared/platform-adapter/main/types";
import { isOnlinePlatform, onlinePlatformLabel } from "@/common/constant";
import { getPlatformDisplayName } from "@shared/platform-adapter/main/url-parser";
import SvgAsset from "@/renderer/components/SvgAsset";
import BrandLoading from "@/renderer/components/BrandLoading";
import PlatformCoverBadge from "@/renderer/components/PlatformCoverBadge";
import PlatformFilterBar from "@/renderer/components/PlatformFilterBar";
import { usePageStateMemory } from "@renderer/core/navigation/navigation-hierarchy";
import "./index.scss";

/**
 * 排行榜（四平台分页）
 *
 * ## 改造前
 * 只公开网易云一个平台的榜单（适配器 `getToplists()` 缺省平台就是 `wy`），
 * 用户看到的是「排行榜里全是网易云的榜」。点进某个榜单还会跳到网络歌单页
 * （`/main/musicsheet/<platform>/<id>?periodic=1`），用 `getSheetDetail` 解析 ——
 * 而榜单 id 并不是歌单 id（`wy` 例外），所以那条链路本身也不可靠。
 *
 * ## 改造后（对照「歌单漫游」页 `recommend-sheets-view`）
 * ```text
 * 顶部平台分页（wy → tx → kg → kw，顺序固定）
 *   → 切平台：有缓存直接铺，没有才发请求（切回来不重复请求）
 *   → 卡片沿用原样式，点了进 /main/toplist-detail/<platform>/<id>
 * ```
 *
 * 接口契约（`PlatformAdapter.getToplists`）：**平台不支持 / 请求失败都返回空数组，不抛错**。
 * 所以「空」既可能是「这个平台真没有榜单」也可能是「这次请求挂了」，UI 无法区分 ——
 * 统一按「这个平台暂时拿不到榜单，稍后重试」处理，并给一个重试按钮。
 */

/** 平台分页顺序（固定：网易云 → QQ音乐 → 酷狗 → 酷我） */
const PLATFORM_TABS: readonly SheetPlatform[] = ["wy", "tx", "kg", "kw"];

/** 默认选中的平台（保持改造前的体验：一进页面就是网易云） */
const DEFAULT_PLATFORM: SheetPlatform = "wy";

/** 拿不到榜单时的统一文案（空数组与请求异常合并成这一句） */
const EMPTY_TEXT = "这个平台暂时拿不到榜单，稍后重试";

export default function ToplistView() {
    const navigate = useNavigate();

    /**
     * 当前选中的平台（只驱动 tab 选中态；数据由 `ensurePlatform` 按 target 拉）
     *
     * 会话级记忆：从榜单页点进某个榜单详情再返回，页面重新挂载时仍停在原来的
     * 平台 tab 上（需求「一级页返回不重置筛选」）。
     */
    const [platform, setPlatform] = usePageStateMemory<SheetPlatform>(
        "toplist:platform",
        DEFAULT_PLATFORM,
    );
    /** 当前平台已加载到的榜单 */
    const [toplists, setToplists] = useState<IRemoteSheet[]>([]);
    /** 当前平台是否在飞（决定占位 / 按钮禁用） */
    const [loading, setLoading] = useState(true);
    /** 当前平台的失败文案（`null` = 正常） */
    const [error, setError] = useState<string | null>(null);

    /**
     * 每个平台一份榜单缓存（`Map` 存在 ref 里，改它不触发重渲染）。
     *
     * 目的只有一个：**切平台来回切不重复请求**。与歌单漫游页同一套写法。
     * ⚠️ 只缓存**非空**结果：空结果缓存下来会让「切回来」永远停在空态，
     * 用户除了点刷新没有别的出路。
     */
    const cacheRef = useRef<Map<SheetPlatform, IRemoteSheet[]>>(new Map());

    /**
     * 竞态序号：切平台 / 刷新都会 `+1`，晚到的旧响应直接丢弃。
     *
     * 典型场景：用户快速点 wy → tx → kg，wy 的响应可能在 kg 之后才回来，
     * 落地就会把 kg 的列表换成 wy 的（tab 高亮与内容对不上）。
     */
    const seqRef = useRef(0);

    /**
     * 切到某个平台：有缓存就直接铺缓存（零请求），没缓存才拉。
     *
     * @param target 目标平台
     */
    const ensurePlatform = useCallback(async (target: SheetPlatform) => {
        const cached = cacheRef.current.get(target);
        if (cached) {
            // 还原缓存也要作废在飞请求：否则上一个平台的响应会盖掉刚还原的数据
            seqRef.current += 1;
            setToplists(cached);
            setLoading(false);
            setError(null);
            return;
        }

        const seq = (seqRef.current += 1);
        setLoading(true);
        setError(null);
        // 先清空：否则加载新平台时会短暂显示上一个平台的榜单
        setToplists([]);

        let result: IRemoteSheet[] = [];
        try {
            result = (await PlatformAdapter.getToplists(target)) ?? [];
        } catch (bridgeError) {
            // 契约上不抛错（失败回空数组），这里兜 bridge 缺失之类的意外
            console.warn(`[toplist-view] 拉取 ${target} 榜单失败`, bridgeError);
            result = [];
        }

        if (seq !== seqRef.current) {
            // 期间切了平台：这批数据属于旧视图，直接丢弃
            return;
        }

        setLoading(false);
        setToplists(result);
        if (result.length === 0) {
            setError(EMPTY_TEXT);
            return;
        }
        cacheRef.current.set(target, result);
    }, []);

    /**
     * 首屏要拉取的平台：**恢复出来的内存值**（离开前停在哪个 tab，回来就还拉哪个）。
     *
     * 用 ref 固定初始值：effect 只跑一次，不能依赖 `platform`，
     * 否则每次切 tab 都会重跑一遍、和 `handleSwitchPlatform` 重复发请求。
     */
    const initialPlatformRef = useRef(platform);

    useEffect(() => {
        // 首屏只初始化默认平台；后续切换全部由 handleSwitchPlatform 驱动，
        // 不放在 effect 里，这样「切回已加载过的平台」才能走缓存、零请求
        void ensurePlatform(initialPlatformRef.current);
    }, [ensurePlatform]);

    /** 切平台：选中态先切（tab 立刻响应），数据按缓存 / 网络取 */
    const handleSwitchPlatform = (next: SheetPlatform) => {
        if (next === platform) {
            return;
        }
        setPlatform(next);
        void ensurePlatform(next);
    };

    /** 重新拉当前平台（刷新按钮与空态重试共用）：先丢缓存，保证真的重新请求 */
    const reloadCurrent = () => {
        if (loading) {
            return;
        }
        cacheRef.current.delete(platform);
        void ensurePlatform(platform);
    };

    /**
     * 打开某个榜单 → 榜单详情页。
     *
     * 为什么不再复用网络歌单页（`/main/musicsheet/<platform>/<id>`）：
     * 榜单 id **不是歌单 id**（`wy` 恰好同号，其它平台不是），网络歌单页走的是
     * `getSheetDetail`（按歌单 id 解析），对 tx / kg / kw 的榜单必然拿不到歌。
     * 所以改为独立路由 `/main/toplist-detail/<platform>/<id>`，
     * 详情页走榜单专用接口 `getToplistDetail`。
     *
     * `state.usr.toplist` 只带**展示用**的首屏信息（标题 / 封面 / 更新说明），
     * 让详情页立刻有内容可画，不必等歌曲返回（不白屏）。
     */
    const openToplist = (item: IRemoteSheet) => {
        navigate(`/main/toplist-detail/${item.platform}/${encodeURIComponent(item.id)}`, {
            state: {
                usr: {
                    toplist: {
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

    /** 标题右侧的说明：加载中 / 已加载条数（失败时交给下面的错误条，不重复说） */
    const descText = loading
        ? "正在获取榜单…"
        : toplists.length > 0
            ? `共 ${toplists.length} 个榜单`
            : "";

    /** 空态与加载中互斥（加载中不发错误条） */
    const showError = !loading && !!error;
    const showPlaceholder = loading;

    return (
        <div id="page-container" className="page-container toplist-view--container">
            <header className="toplist-view--header">
                <div>
                    <h1 className="wj-t-title2">排行榜</h1>
                    {descText ? <p className="toplist-view--desc">{descText}</p> : null}
                </div>
                <button
                    type="button"
                    className="toplist-view--refresh"
                    onClick={reloadCurrent}
                    disabled={loading}
                >
                    {loading ? <BrandLoading size={14} label="刷新中" /> : null}
                    <span>{loading ? "加载中" : "刷新"}</span>
                </button>
            </header>

            {/* 平台筛选：与首页同款（原生 icon + 弹簧放大，四家单选，无「全部」） */}
            <PlatformFilterBar
                platforms={PLATFORM_TABS}
                selected={[platform]}
                onChange={(next) => handleSwitchPlatform(next as SheetPlatform)}
                ariaLabel="榜单平台"
            />

            {showError ? (
                <div className="toplist-view--error">
                    <span>{error}</span>
                    <button type="button" onClick={reloadCurrent}>
                        重试
                    </button>
                </div>
            ) : null}

            {/* `platform` 是页面级的 `SheetPlatform`，而标签表只覆盖 `OnlinePlatform`。
                四家分页（wy/tx/kg/kw）恒在后者内；守卫只为防御异常的记忆值（如 mg），
                命中时回落到 URL 层的平台中文名，绝不拿别的平台名顶替。 */}
            {showPlaceholder ? (
                <div className="toplist-view--placeholder">
                    正在加载{isOnlinePlatform(platform) ? onlinePlatformLabel[platform] : getPlatformDisplayName(platform)}的榜单…
                </div>
            ) : null}

            {!showError && !showPlaceholder ? (
                <div className="toplist-view--grid">
                    {toplists.map((item) => (
                        <button
                            key={`${item.platform}-${item.id}`}
                            type="button"
                            className="toplist-card"
                            onClick={() => openToplist(item)}
                            title={item.title}
                        >
                            <div className="toplist-card--cover">
                                {item.artwork ? (
                                    <img src={item.artwork} alt="" loading="lazy" />
                                ) : (
                                    <div className="toplist-card--cover-fallback">
                                        <SvgAsset iconName="trophy" />
                                    </div>
                                )}
                                {/* 更新频率（「每日更新」这类）；有的平台不给就干脆不渲染 */}
                                {item.description ? (
                                    <span className="toplist-card--badge">{item.description}</span>
                                ) : null}
                                {/* 封面右上角：来源平台原生 icon（与歌单 / 专辑卡同一套角标） */}
                                <PlatformCoverBadge platform={item.platform} />
                            </div>
                            <span className="toplist-card--title">{item.title}</span>
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    );
}
