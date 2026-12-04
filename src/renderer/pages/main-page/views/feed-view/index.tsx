import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import { RequestStateCode } from "@/common/constant";
import MusicSheetlikeView from "@/renderer/components/MusicSheetlikeView";
import SvgAsset from "@/renderer/components/SvgAsset";
import { saveSongsAsLocalSheet } from "@renderer/core/music-sheet/save-as";
import { startShuffleMode } from "@renderer/pages/main-page/views/shuffle-view/controller";
import {
    FEED_SIZE,
    FEED_TITLE,
    formatFeedSource,
    isFeedKind,
    loadDailyAll,
    loadFeed,
    type FeedKind,
    type FeedPlatform,
} from "@renderer/core/home-feed";
import "./index.scss";

/** 首页 feed 页的固定落地路由 */
const HOME_PATH = "/main/home";

/**
 * path: `/main/feed/:kind`
 *
 * `kind` 四态：
 * - `brush` 刷歌 —— 给一个「进入刷歌模式」的按钮（刷歌是独立竖屏模式，
 *   **不发任何 feed 请求**）；
 * - `daily` —— 走 `loadDailyAll`（**与首页卡片同一个入口**：登录平台的日推全量 + 去重
 *   + 本地候选池补充，不截断）；
 * - `hot` / `new` —— 走 `loadFeed`（公共 feed，多平台合并 + 10 分钟缓存）；
 * - 其它 —— 未知栏目提示。
 *
 * ⚠️ `daily` 与 `hot`/`new` 的数据源不同是**故意的**：平台没有「账号版热歌」，
 * 而每日推荐必须是「我的账号的」。历史 bug 就是这里也用了 `loadFeed("daily")`，
 * 于是从首页卡片点进来看到的是另一批歌。
 *
 * 为什么拆成三个子组件：`useParams` 之后要按 kind 分派，
 * 而「刷歌」不该跑任何 hook / 请求，只能靠子组件边界隔开（React 不允许条件调用 hook）。
 */
export default function FeedView() {
    const { kind } = useParams<{ kind: string }>();

    return (
        <div id="page-container" className="page-container feed-view-container">
            {kind === "brush" ? (
                <BrushPlaceholder />
            ) : isFeedKind(kind) ? (
                <FeedSheet kind={kind} />
            ) : (
                <UnknownFeed kind={kind} />
            )}
        </div>
    );
}

/**
 * 刷歌落地页（`/main/feed/brush`）。
 *
 * 正常的入口是首页「刷歌」卡片 —— 它直接进刷歌模式，不经过这里。
 * 这个页面现在只服务「手输 / 旧链接进来」的情况：给一个按钮把用户送进刷歌模式，
 * 免得看到一个「功能开发中」的死胡同（刷歌已经能用了）。
 */
function BrushPlaceholder() {
    const navigate = useNavigate();

    return (
        <div className="feed-view--placeholder">
            <span className="feed-view--placeholder-icon">
                <SvgAsset iconName="sparkles" />
            </span>
            <h1 className="wj-t-large-title feed-view--placeholder-title">刷歌</h1>
            <p className="wj-t-subhead">按你的口味连续推荐，窗口会变成竖屏</p>
            <p className="wj-t-caption">进入后点左上角房子图标可以随时回来</p>
            <button
                type="button"
                className="feed-view--primary"
                onClick={() => {
                    void startShuffleMode();
                }}
            >
                进入刷歌模式
            </button>
            <button
                type="button"
                className="feed-view--primary"
                onClick={() => navigate(HOME_PATH)}
            >
                返回首页
            </button>
        </div>
    );
}

/** 未知栏目（手输 URL 的兜底） */
function UnknownFeed(props: { kind?: string }) {
    const navigate = useNavigate();

    return (
        <div className="feed-view--placeholder">
            <span className="feed-view--placeholder-icon">
                <SvgAsset iconName="question-mark-circle" />
            </span>
            <h1 className="wj-t-large-title feed-view--placeholder-title">未知栏目</h1>
            <p className="wj-t-subhead">没有名为「{props.kind ?? ""}」的推荐栏目</p>
            <button
                type="button"
                className="feed-view--primary"
                onClick={() => navigate(HOME_PATH)}
            >
                返回首页
            </button>
        </div>
    );
}

/** 三类 feed 的列表页 */
function FeedSheet(props: { kind: FeedKind }) {
    const { kind } = props;
    const navigate = useNavigate();

    const [state, setState] = useState<RequestStateCode>(RequestStateCode.PENDING_FIRST_PAGE);
    const [songs, setSongs] = useState<IMusic.IMusicItem[]>([]);
    const [platforms, setPlatforms] = useState<FeedPlatform[]>([]);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    /** 取一次数据（首次进入与「重试」共用） */
    const load = useCallback(async () => {
        setState(RequestStateCode.PENDING_FIRST_PAGE);
        setErrorMessage(null);
        try {
            /**
             * 「每日推荐」必须和首页卡片**用同一个入口**（`loadDailyAll`）。
             *
             * 历史 bug：卡片调 `loadAccountDaily(30)` 拿账号日推，这里调
             * `loadFeed("daily")` 拿公共日推 —— 用户从卡片点进来看到的是另一批歌，
             * 而且数量对不上（30 首的配额 vs 平台全量）。
             *
             * `loadDailyAll` 的 `songs` **不做任何截断**：登录了几个平台就把它们的
             * 日推全部列出来（跨平台已去重），再带上本地候选池的补充。
             */
            const result = kind === "daily" ? await loadDailyAll() : await loadFeed(kind, FEED_SIZE);
            setSongs(result.songs);
            setPlatforms(result.platforms);
            if (result.songs.length === 0) {
                setErrorMessage("这个栏目暂时没有可用的歌曲");
                setState(RequestStateCode.ERROR);
                return;
            }
            setState(RequestStateCode.FINISHED);
        } catch (error) {
            setSongs([]);
            setPlatforms([]);
            setErrorMessage(`加载失败：${(error as Error)?.message ?? "未知错误"}`);
            setState(RequestStateCode.ERROR);
        }
    }, [kind]);

    useEffect(() => {
        void load();
    }, [load]);

    /**
     * 虚拟歌单：`MusicSheetlikeView` 只认 `IMusic.IMusicSheetItem`，
     * feed 不是数据库里的歌单，所以在这里临时造一个（写法同 `useRecentlyPlaylistSheet`）。
     */
    const musicSheet: IMusic.IMusicSheetItem = useMemo(
        () => ({
            id: `feed:${kind}`,
            platform: `feed:${kind}`,
            title: FEED_TITLE[kind],
            description: songs.length > 0 ? formatFeedSource(platforms) : "正在加载…",
            artwork: songs[0]?.artwork,
            musicList: songs,
        }),
        [kind, platforms, songs],
    );

    if (state === RequestStateCode.ERROR) {
        return (
            <div className="feed-view--placeholder">
                <span className="feed-view--placeholder-icon">
                    <SvgAsset iconName="question-mark-circle" />
                </span>
                <h1 className="wj-t-large-title feed-view--placeholder-title">
                    {FEED_TITLE[kind]}
                </h1>
                <p className="wj-t-subhead">{errorMessage ?? "暂时取不到内容"}</p>
                <p className="wj-t-caption">可能是网络异常或平台限流，稍后再试</p>
                <div className="feed-view--placeholder-actions">
                    <button type="button" className="feed-view--primary" onClick={load}>
                        重试
                    </button>
                    <button
                        type="button"
                        className="feed-view--ghost"
                        onClick={() => navigate(HOME_PATH)}
                    >
                        返回首页
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="feed-view--sheet">
            {/**
             * feed 是**没有落库实体**的虚拟歌单：改名 / 换封面 / 删歌都没有落地处。
             * `MusicSheetlikeView` 内部已经按「id 是否在 musicSheetsStore 里」推断出同样结论，
             * 这里显式传 `canEditMeta={false}` / `canChangeCover={false}` 是**双保险**
             * （万一将来虚拟歌单的 id 形态变化，不至于把幽灵歌单放回来）。
             *
             * 注意「批量」入口仍然保留：批量播放 / 添加到歌单 / 批量下载对 feed 列表有效。
             */}
            <MusicSheetlikeView
                hidePlatform
                canEditMeta={false}
                canChangeCover={false}
                musicSheet={musicSheet}
                musicList={songs}
                state={state}
                options={
                    <FeedSheetOptions
                        songs={songs}
                        title={FEED_TITLE[kind]}
                        description={musicSheet.description}
                    ></FeedSheetOptions>
                }
            ></MusicSheetlikeView>
        </div>
    );
}

interface IFeedSheetOptionsProps {
    /** 当前列表里的曲目（收藏就是存这一份） */
    songs: IMusic.IMusicItem[];
    /** 栏目名，作为新歌单标题 */
    title: string;
    /** 栏目来源说明，作为新歌单简介 */
    description?: string;
}

/**
 * feed 页（每日推荐 / 热歌速递 / 新歌推荐）的落点按钮。
 *
 * 每日推荐 / 热歌 / 新歌是周期性内容，不提供订阅（用户裁决 2026-11-08），只支持收藏为快照。
 *
 * 「收藏」= 把**当前这一份**存成本地收藏歌单，之后可自由增删；
 * 栏目明天换内容也不会影响已收藏的那份 —— 这正是「快照」与「订阅」的分界。
 */
function FeedSheetOptions(props: IFeedSheetOptionsProps) {
    const { songs, title, description } = props;

    /** 是否正在收藏（这个组件只剩这一个动作） */
    const [busy, setBusy] = useState(false);

    const disabled = songs.length === 0 || busy;

    const saveAsLocal = async () => {
        if (disabled) {
            return;
        }
        setBusy(true);
        try {
            await saveSongsAsLocalSheet({
                title,
                cover: songs[0]?.artwork,
                description,
                songs: [...songs],
            });
            toast.success(`已收藏到本地歌单（${songs.length} 首），可自由编辑`);
        } catch (e) {
            toast.error(`收藏失败：${(e as Error)?.message ?? "未知错误"}`);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div
            role="button"
            className="option-button"
            data-type="normalButton"
            data-disabled={disabled}
            title="存为本地收藏歌单：生成一份可自由增删的快照，每日推荐会变化，收藏的是当前这一份"
            onClick={() => {
                void saveAsLocal();
            }}
        >
            <SvgAsset iconName="heart-outline"></SvgAsset>
            <span>{busy ? "收藏中…" : "收藏"}</span>
        </div>
    );
}
