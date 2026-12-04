import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { toast } from "react-toastify";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSheet, SheetPlatform } from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import MusicSheetlikeView from "@/renderer/components/MusicSheetlikeView";
import SvgAsset from "@/renderer/components/SvgAsset";
import { saveSongsAsLocalSheet } from "@/renderer/core/music-sheet/save-as";
import "./index.scss";

/**
 * 榜单详情页：`/main/toplist-detail/:platform/:id`
 *
 * ## 为什么必须用 `getToplistDetail`，不能复用网络歌单页
 * 榜单 id **不是歌单 id**（`wy` 恰好同号，tx / kg / kw 都不是）。
 * 网络歌单页走 `getSheetDetail(sheetId)`（按歌单 id 解析），
 * 拿榜单 id 去调只会拿到空歌单 —— 这正是改造前「点进去永远空白」的根因。
 * 所以榜单有专用接口，并按平台分发：`getToplistDetail(platform, id)`。
 *
 * ## 与改造前的区别
 * 改造前这个页面读 `history.state.usr.toplist` 并调插件的 `getTopListDetail`：
 * 1. 落雪音源脚本没实现该方法 → 永远空；
 * 2. 路由只有 `:platform`（**没有 `:id`**），而 id 只能从 `history.state` 里拿，
 *    刷新或直链进来就没有了；
 * 3. 全仓**没有任何入口**指向它 —— 所以一直没被发现。
 *
 * 现在：路由带 `:platform/:id`，数据走平台适配器，渲染复用 `MusicSheetlikeView`
 * （与网络歌单页同一套列表 / 播放 / 下载能力）。
 *
 * ## 首屏不白屏
 * 列表项从排行榜页跳过来时会在 `state.usr.toplist` 里带一份展示信息
 * （标题 / 封面 / 更新说明）。它**只用于首屏兜底**：接口一回来就以接口为准。
 * 直链进来时没有这份 state，标题会先显示占位「榜单」，等接口回来自动替换。
 */

/** 支持榜单的平台（与侧栏排行榜的平台分页一致；`qishui` 只为兼容手改地址栏的历史链接） */
const TOPLIST_PLATFORMS: readonly SheetPlatform[] = ["wy", "tx", "kg", "kw", "qishui"];

/** 拿不到歌曲时的统一文案 */
const EMPTY_TEXT = "这个榜单暂时拿不到歌曲，稍后重试";

/** 直链进来（没有 `history.state`）时的标题占位 */
const FALLBACK_TITLE = "榜单";

/** 从排行榜页跳过来时带的展示信息（全部可选：直链进来时一个都没有） */
interface IToplistBrief {
    platform?: string;
    id?: string;
    title?: string;
    artwork?: string;
    description?: string;
}

/**
 * 判断路由参数里的平台 key 是否是可用的榜单平台。
 *
 * `params.platform` 来自 URL，类型上是任意字符串（手改地址栏 / 历史脏数据），
 * 必须收敛成 `SheetPlatform` 才能喂给适配器。
 *
 * @param value 路由里的平台 key
 * @returns 是否为受支持的平台
 */
function isToplistPlatform(value: string | undefined): value is SheetPlatform {
    return (TOPLIST_PLATFORMS as readonly string[]).includes(value ?? "");
}

/**
 * 读路由 state 里的首屏展示信息。
 *
 * `history.state` 由 router 托管，类型是 `any`，所以在这里一次性收敛成结构化对象，
 * 避免页面各处散落 `?.` 取值。
 *
 * @returns 展示信息（拿不到时为空对象）
 */
function readToplistBrief(): IToplistBrief {
    const state = history.state as { usr?: { toplist?: IToplistBrief } } | null | undefined;
    return state?.usr?.toplist ?? {};
}

export default function TopListDetailView() {
    const params = useParams<{ platform?: string; id?: string }>();
    /** 平台 key（URL 原文，可能非法） */
    const platform = params?.platform ?? "";
    /** 榜单 id（URL 原文） */
    const toplistId = params?.id ?? "";

    // 只在挂载时读一次：它是「首屏兜底」，不该随重渲染反复取全局对象
    const brief = useMemo(() => readToplistBrief(), []);

    /** 接口返回的榜单（`null` = 还没拿到 / 拿不到） */
    const [sheet, setSheet] = useState<IRemoteSheet | null>(null);
    /** 列表请求状态（喂给 `MusicSheetlikeView` 的 `state`） */
    const [state, setState] = useState<RequestStateCode>(RequestStateCode.PENDING_FIRST_PAGE);
    /** 失败文案（`null` = 正常 / 还在加载） */
    const [error, setError] = useState<string | null>(null);

    /** 竞态序号：重试 / 路由参数变化都 `+1`，晚到的旧响应直接丢弃 */
    const seqRef = useRef(0);

    /**
     * 拉一次榜单全量歌曲（首屏与「重试」共用）。
     *
     * `getToplistDetail` 的契约是**失败返回空歌单、不抛错**，
     * 所以「空」与「失败」在返回值上无法区分，统一按空态文案处理；
     * 这里的 try/catch 只兜 bridge 缺失之类的意外。
     */
    const load = useCallback(async () => {
        if (!isToplistPlatform(platform) || !toplistId) {
            setSheet(null);
            setState(RequestStateCode.ERROR);
            setError("榜单地址不完整，请回到排行榜重新进入");
            return;
        }

        const seq = (seqRef.current += 1);
        setState(RequestStateCode.PENDING_FIRST_PAGE);
        setError(null);

        let result: IRemoteSheet | null = null;
        try {
            result = await PlatformAdapter.getToplistDetail(platform, toplistId);
        } catch (requestError) {
            console.warn(
                `[toplist-detail] 拉取榜单失败（platform=${platform} id=${toplistId}）`,
                requestError,
            );
            result = null;
        }

        if (seq !== seqRef.current) {
            // 期间又发了一次请求（重试 / 换榜单）：这批数据属于旧视图，直接丢弃
            return;
        }

        const songs = Array.isArray(result?.songs) ? result.songs : [];
        setSheet(result);
        if (songs.length === 0) {
            // 榜单确实可能一首都没有（平台改版 / 请求失败），两者都给重试入口
            setState(RequestStateCode.ERROR);
            setError(EMPTY_TEXT);
            return;
        }
        setState(RequestStateCode.FINISHED);
    }, [platform, toplistId]);

    useEffect(() => {
        void load();
    }, [load]);

    /** 全量歌曲（接口没回来时是空数组，列表显示 Loading） */
    const songs = useMemo<IMusic.IMusicItem[]>(
        () => (Array.isArray(sheet?.songs) ? (sheet.songs as IMusic.IMusicItem[]) : []),
        [sheet],
    );

    /**
     * 映射成 `MusicSheetlikeView` 认识的歌单形态。
     *
     * 优先级：接口结果 > 路由 state 的展示信息 > 占位文案。
     * 这样「从排行榜点进来」能立刻画出标题封面（不白屏），
     * 「直链进来」则会先显示占位标题，接口回来后再补齐。
     *
     * ⚠️ 不要给 `type`（保持 `undefined`）：这个 id 不在 `musicSheetsStore` 里，
     * `sheet-exists` 会据此判定为虚拟歌单，从而隐藏「编辑 / 换封面 / 删歌」——
     * 对榜单正合适（榜单内容以平台为准，本地改没有意义）。
     */
    const musicSheet = useMemo<IMusic.IMusicSheetItem>(
        () => ({
            platform,
            id: toplistId,
            title: sheet?.title || brief.title || FALLBACK_TITLE,
            artwork: sheet?.artwork ?? brief.artwork,
            description: sheet?.description ?? brief.description,
            // 「共 N 首」用实际拿到的曲目数，而不是平台声明的总数
            worksNum: songs.length,
            musicList: songs,
        }),
        [platform, toplistId, sheet, brief, songs],
    );

    /** 失败态：整页换成空态块（带标题，用户能确认自己点的是哪个榜） */
    if (state === RequestStateCode.ERROR) {
        return (
            <div id="page-container" className="page-container toplist-detail--container">
                <div className="toplist-detail--placeholder">
                    <span className="toplist-detail--placeholder-icon">
                        <SvgAsset iconName="trophy" />
                    </span>
                    <h1 className="toplist-detail--placeholder-title">{musicSheet.title}</h1>
                    <p className="toplist-detail--placeholder-desc">{error ?? EMPTY_TEXT}</p>
                    <button
                        type="button"
                        className="toplist-detail--primary"
                        onClick={() => {
                            void load();
                        }}
                    >
                        重试
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div id="page-container" className="page-container toplist-detail--container">
            <MusicSheetlikeView
                musicSheet={musicSheet}
                musicList={songs}
                state={state}
                options={
                    <ToplistOptions
                        title={musicSheet.title}
                        artwork={musicSheet.artwork}
                        description={musicSheet.description}
                        songs={songs}
                        loading={state === RequestStateCode.PENDING_FIRST_PAGE}
                    />
                }
            />
        </div>
    );
}

/** 「收藏」按钮的入参 */
interface IToplistOptionsProps {
    /** 榜单标题（落成本地歌单名） */
    title: string;
    /** 封面 */
    artwork?: string;
    /** 简介 / 更新说明 */
    description?: string;
    /** 当前已拿到的全量曲目 */
    songs: IMusic.IMusicItem[];
    /** 是否还在拉取（拉取中不允许点） */
    loading: boolean;
}

/**
 * 榜单详情页的落点按钮。
 *
 * ## 为什么只有「收藏」，没有「订阅」
 * 榜单是**周期性 / 轮换的内容**（每天、每周更新，排位与曲目整体更替）。
 * 用户裁决：周期性内容不可订阅、只能收藏 —— 订阅的语义是
 * 「跟着一张**真实歌单**持续同步它的增删」，套在榜单上就会变成
 * 「每次同步把上周的榜单换成这周的」，与用户对「订阅」的预期完全相反。
 *
 * 所以这里只保留「收藏」：落一份**当前这一份榜单**的本地快照，可自由增删，
 * 下周榜单变了也不影响已经收藏的那份（这正是快照的价值）。
 *
 * ## 为什么可以直接拿 `songs` 落库
 * `getToplistDetail` 返回的 songs 已经是**全量**（适配器内部按平台上限翻页封顶），
 * 不像改造前的插件版只给第一页 —— 那时必须先 `fetchToplistSongs` 翻到底再落库，
 * 否则用户会拿到「只有前 100 首」的歌单而且不报错。
 */
function ToplistOptions(props: IToplistOptionsProps) {
    const { title, artwork, description, songs, loading } = props;

    /** 是否正在写库（防连点：两帧之间按钮都可点就会落出两张一样的歌单） */
    const [saving, setSaving] = useState(false);

    /** 加载中 / 写库中 / 一首歌都没有 → 不可点 */
    const disabled = loading || saving || songs.length === 0;

    /**
     * 收藏 = 落一份本地快照（可重复，每次都是一份新的）。
     *
     * 走 `core/music-sheet/save-as` 的统一实现（与网络歌单页、feed 页同一份代码），
     * 不在这里重写 `addSheet → updateSheet → replaceSheetMusicList` 三步。
     */
    const save = async () => {
        if (disabled) {
            return;
        }
        setSaving(true);
        try {
            await saveSongsAsLocalSheet({
                title,
                cover: artwork,
                description,
                songs,
            });
            toast.success(`已收藏到本地歌单（${songs.length} 首），可自由编辑`);
        } catch (saveError) {
            toast.error(`收藏失败：${(saveError as Error)?.message ?? "未知错误"}`);
        } finally {
            setSaving(false);
        }
    };

    return (
        <>
            <div
                role="button"
                className="option-button"
                data-type="normalButton"
                data-disabled={disabled}
                title="存为本地收藏歌单：榜单会周期性变化，收藏的是当前这一份"
                onClick={() => {
                    void save();
                }}
            >
                <SvgAsset iconName="heart-outline" />
                <span>{saving ? "收藏中…" : "收藏"}</span>
            </div>
            {/* 「共 N 首」跟在按钮后面：只在真的拿到歌时显示，避免出现「共 0 首」 */}
            {songs.length > 0 ? (
                <span className="toplist-detail--count">共 {songs.length} 首</span>
            ) : null}
        </>
    );
}
