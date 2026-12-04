/**
 * @file album-view/index.tsx
 * @description
 * 专辑详情页：`/main/album/:platform/:id?title=&artwork=`
 *
 * ## 改造前后
 * - 改造前：读 `history.state.usr.albumItem`，调插件的 `getAlbumInfo` 拉曲目。
 *   落雪音源脚本不实现这个方法 → 页面永远空白，且刷新一次连标题都没了。
 * - 现在：路由自带 `:platform/:id`，数据走平台适配器；标题与封面走 query 兜底，
 *   刷新 / 直链进来也能先把页头画出来再等数据。
 *
 * ## 为什么**不**复用 `MusicSheetlikeView`（方案二）
 *
 * `MusicSheetlikeView` 是歌单页的通用外壳，好处是播放全部 / 批量 / 列表全都白送。
 * 但它对专辑场景有两处硬伤，且都改不动：
 *
 * 1. **页头信息不够**：`Header` 只渲染 封面 / 标题 / 简介 / 播放量 / 创建时间 / 歌手（纯文本）。
 *    专辑必须显示的 **发行日期**、**唱片公司** 它没有位置放；而
 *    **歌手名不可点击** —— 专辑页点歌手进歌手页是最常用的动作之一。
 *    要补就得改 `MusicSheetlikeView/Header`，那是 6 个页面共用的组件
 *    （本地歌单 / 平台歌单 / 榜单 / 最近播放 / feed / 专辑），为专辑改它有连带风险。
 * 2. **它带的是「歌单」语义**：编辑元信息、换封面、批量删歌、订阅/收藏按钮都挂在
 *    「这个 id 在不在库里」的推断上。专辑是平台侧内容，这些按钮全都不该出现，
 *    现在靠 `sheet-exists` 的推断能隐掉，但那是**副作用**而不是设计意图。
 *
 * 所以这里自己写页头（封面 / 专辑名 / 可点击歌手 / 发行日期 / 唱片公司 / 可折叠简介），
 * 曲目列表直接复用 `MusicList` —— 双击播放、右键菜单（下一首播放 / 添加到歌单 / 下载）、
 * 收藏、虚拟滚动、排序全都在 `MusicList` 里，一样白送。
 *
 * ⚠️ **专辑是周期性 / 平台侧内容，页面上不许出现「订阅」按钮**（用户裁决）。
 * 这里没有任何订阅入口；「播放全部 / 随机播放」是纯本地播放动作。
 *
 * ## 「收藏」在这个页面是什么意思（用户裁决，别改口径）
 *
 * 页头的「收藏」**不是**「把这张专辑加进某个收藏夹」——那种「收藏专辑 / 收藏歌手」
 * 的实体收藏已明确不做。这里的收藏只有一个含义：
 *
 * > 把**这张专辑当前的曲目**收进用户指定的**本地歌单**（可以新建，也可以选已有的）。
 *
 * 具体落到实现上，就是一行 `showModal("AddMusicToSheet", { musicItems: songs })`：
 * 项目里本来就有这个弹层（`MusicList` 的行操作、歌单页的批量添加都在用），
 * 它天然就是「顶部新建本地歌单 / 下方列出全部已有歌单」的形态，
 * 数量也在标题里显示（`添加到我的歌单 (N)`）。
 *
 * **所以页面不自己建歌单、不自己判重名、不自己弹确认框**：
 * - 建歌单交给弹层里的 `AddNewSheet`（它自己处理命名）；
 * - 加到已有歌单交给弹层里的 `addMusicToSheet`；
 * - 成功与否、什么时候关弹层，全由弹层自己负责。
 * 页面只做两件事：**把哪批歌交出去**、**按钮什么时候可点**。
 *
 * 曲目只从当前已加载的 `songs` 里取，**不为了收藏再打一次网络请求** ——
 * 用户点收藏时看到的就是这 N 首，多拉一次反而可能拉出不一样的列表。
 *
 * ## 「批量管理」为什么直接用 `MusicList` 的多选
 *
 * `MusicList` 的 `selectable` / `selectedKeys` / `onSelectionChange` 三件套已经在
 * 歌单页（`MusicSheetlikeView`）验证过交互，这里只把状态提到页面级，
 * 好让页头按钮行能读到「选了几首」。**不另写一套选择器**：两套选择规则迟早会分叉
 * （比如一处支持 Shift 连选、另一处不支持）。
 */

import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { toast } from "react-toastify";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import { RepeatMode, RequestStateCode } from "@/common/constant";
import { getPlatformMeta } from "@/common/platform-meta";
import ArtistLink from "@/renderer/components/ArtistLink";
import Loading from "@/renderer/components/Loading";
import MusicList from "@/renderer/components/MusicList";
import SvgAsset from "@/renderer/components/SvgAsset";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import { showModal } from "@/renderer/components/Modal";
import Downloader from "@renderer/core/downloader";
import trackPlayer from "@renderer/core/track-player";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import albumImg from "@/assets/imgs/album-cover.jpg";
import useAlbumDetail from "./hooks/useAlbumDetail";
import {
    buildAlbumViewModel,
    isAlbumPlatform,
    resolveAlbumBrief,
    type IAlbumBrief,
} from "./hooks/album-view-model";
import {
    isAllSelected,
    resolveSelectedSongs,
    toggleSelectAll,
} from "./hooks/album-actions";
import "./index.scss";

/** 拿不到曲目时的统一文案 */
const EMPTY_TEXT = "这张专辑暂时拿不到曲目，稍后重试";

/** 路由缺参数（手改地址栏 / 历史脏数据）时的文案 */
const BROKEN_ROUTE_TEXT = "专辑地址不完整，请回到上一页重新进入";

/**
 * 读 `history.state.usr.albumItem`（跳转来源带过来的首屏信息）。
 *
 * `history.state` 由 router 托管，类型是 `any`，在这里一次性收敛成结构化对象，
 * 避免页面各处散落 `?.`。拿不到就是 `null` —— 直链进来、刷新之后都属于这种情况，
 * 那时只能靠 URL 上的 query 兜底。
 *
 * @returns 首屏兜底信息（拿不到时 `null`）
 */
function readAlbumItemFromHistory(): IAlbumBrief | null {
    const state = history.state as
        | { usr?: { albumItem?: IAlbumBrief } }
        | null
        | undefined;
    return state?.usr?.albumItem ?? null;
}

export default function AlbumView() {
    const params = useParams<{ platform?: string; id?: string }>();
    const [searchParams] = useSearchParams();

    /** 平台 key（URL 原文，可能非法） */
    const platform = params?.platform ?? "";
    /** 专辑 id（URL 原文） */
    const albumId = params?.id ?? "";

    /**
     * 首屏兜底信息：query 优先，其次 `history.state`（原因见 `resolveAlbumBrief`）。
     *
     * 依赖 `searchParams`：同一组件实例内换专辑（路由参数变化）时 query 也会变，
     * 这里跟着重算，页头不会停留在上一张专辑的标题上。
     */
    const brief = useMemo(
        () =>
            resolveAlbumBrief(
                {
                    title: searchParams.get("title"),
                    artwork: searchParams.get("artwork"),
                },
                readAlbumItemFromHistory(),
            ),
        [searchParams],
    );

    const { state, album, songs, retry } = useAlbumDetail(platform, albumId);

    /** 展示模型：接口 > 兜底 > 占位（映射规则全部在纯函数里，有单测） */
    const model = useMemo(
        () => buildAlbumViewModel({ platform, id: albumId, album, brief }),
        [platform, albumId, album, brief],
    );

    /** 简介默认折叠（QQ 音乐的简介可能几百字，全展开会把列表顶到屏幕外） */
    const [descriptionFolded, setDescriptionFolded] = useState(true);

    // ── 批量管理（多选）状态 ────────────────────────────────
    /** 是否处于批量管理（多选）模式 */
    const [selecting, setSelecting] = useState(false);
    /**
     * 已选中的歌曲 key（`platform:id`，口径见 `hooks/album-actions.ts`）。
     *
     * 状态提到页面级而不是塞进 `MusicList`：页头的「收藏选中(N)」「下载选中(N)」
     * 需要读它。`MusicList` 只负责把点击换算成新的 Set 回传。
     */
    const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
        () => new Set<string>(),
    );

    /**
     * 换专辑（路由参数变化）时退出多选并清空选中。
     *
     * 不清的后果：从专辑 A 勾了 5 首，点歌手名跳到专辑 B，页头仍显示
     * 「收藏选中(5)」—— 而这 5 个 key 在 B 里一首都不存在，
     * 点「收藏选中」会把 B 的 0 首歌交给弹层（`resolveSelectedSongs` 过滤后为空）。
     */
    useEffect(() => {
        setSelecting(false);
        setSelectedKeys(new Set<string>());
    }, [platform, albumId]);

    /**
     * 传给 `MusicList` 的歌单身份。
     *
     * `MusicList` 是 `memo` 的，`musicSheet` 用 `isSameMedia`（比 platform + id）判等，
     * 但还是用 `useMemo` 固定身份 —— 免得列表每次渲染都重算一遍列模型之外的东西。
     */
    const musicSheetIdentity = useMemo<IMusic.IMusicSheetItem>(
        () => ({
            platform,
            id: albumId,
            title: model.title,
            artwork: model.artwork,
        }),
        [platform, albumId, model.title, model.artwork],
    );

    const platformMeta = getPlatformMeta(model.platform);
    /** 合法的平台才能作为 `ArtistLink` 的优先搜索平台；非法值传 `undefined` */
    const linkPlatform: SheetPlatform | undefined = isAlbumPlatform(platform)
        ? platform
        : undefined;

    /** 路由本身就不完整：不发请求（hook 里也已经拦了），直接给文案 */
    const routeBroken = !isAlbumPlatform(platform) || !albumId;
    const loading = state === RequestStateCode.PENDING_FIRST_PAGE;

    /** 播放全部：整张专辑替换播放队列 */
    const playAll = () => {
        // 多选模式下禁用（按钮上也有 `data-disabled`）：整张播放会把用户刚勾的
        // 那几首冲刷出队列，属于误触成本最高的一类操作
        if (selecting) {
            return;
        }
        if (songs.length) {
            trackPlayer.playMusicWithReplaceQueue(songs);
        }
    };

    /** 随机播放：先切成随机模式再起播，否则 `replaceQueue` 内部不会打乱 */
    const playShuffle = () => {
        if (selecting) {
            return;
        }
        if (!songs.length) {
            return;
        }
        trackPlayer.setRepeatMode(RepeatMode.Shuffle);
        trackPlayer.playMusicWithReplaceQueue(songs);
    };

    // ── 批量管理：进入 / 退出 ────────────────────────────────

    /** 退出批量管理并清空选中 */
    const exitSelecting = () => {
        setSelecting(false);
        setSelectedKeys(new Set<string>());
    };

    /** 全选 / 取消全选（判定见 `album-actions.toggleSelectAll`，有单测） */
    const selectAllOrNot = () => {
        setSelectedKeys(toggleSelectAll(songs, selectedKeys));
    };

    /** 选中的歌曲对象（保持专辑曲序，不是用户点击顺序） */
    const selectedSongs = useMemo(
        () => resolveSelectedSongs(songs, selectedKeys),
        [songs, selectedKeys],
    );

    /** 是否已经全选：决定按钮显示「全选」还是「取消全选」 */
    const allSelected = useMemo(
        () => isAllSelected(songs, selectedKeys),
        [songs, selectedKeys],
    );

    /**
     * 收藏整张专辑（页头「收藏」）。
     *
     * **一行就够**：`AddMusicToSheet` 弹层本身就是「顶部新建本地歌单 / 下方列出全部
     * 已有歌单」的形态，标题里还会显示数量（`添加到我的歌单 (N)`）。用户既可以把
     * 这张专辑收进一个**新**歌单（弹层顶部那一项会再叠 `AddNewSheet`，命名由它负责），
     * 也可以直接挑一个**已有**歌单塞进去 —— 后者正是「方便用户收藏歌手的作品」这个
     * 需求的落点：先把专辑收进一张「周杰伦精选」，下一张专辑再点收藏选同一张即可。
     *
     * 所以页面**不**自己建歌单、**不**判重名、**不**弹二次确认、**不**自己 toast：
     * 加歌和关弹层都在模板里（`MusicList` 行操作、歌单页批量添加用的是同一个入口）。
     * 页面只负责「把哪批歌交出去」——数量就是当前已加载的 `songs`，
     * 与页头「共 N 首」同一口径，不会出现弹层说 11 首、列表只有 10 首的错位。
     */
    const favoriteAlbum = () => {
        if (!songs.length) {
            return;
        }
        showModal("AddMusicToSheet", { musicItems: songs });
    };

    /** 收藏选中的歌曲（批量模式）：同一个弹层，只换数据源 */
    const favoriteSelected = () => {
        if (!selectedSongs.length) {
            return;
        }
        showModal("AddMusicToSheet", { musicItems: selectedSongs });
    };

    /**
     * 下载选中的歌曲。
     *
     * 直接复用 `Downloader.startDownload` —— 与 `MusicList` 行尾下载按钮、
     * 右键菜单「下载」是**同一个入口**（它自己会过滤掉已下载和本地音乐、
     * 自动进任务队列），不另写一套下载逻辑。
     */
    const downloadSelected = () => {
        if (!selectedSongs.length) {
            return;
        }
        void Downloader.startDownload(selectedSongs);
        toast.success(`已加入下载队列：${selectedSongs.length} 首`);
    };

    /**
     * 列表区域。
     *
     * 三种状态分开画，而不是全丢给 `MusicList` 的 `state`：
     * `MusicList` 在空列表时只会显示通用空态，给不出「重试」这种可操作的出口。
     */
    let body: ReactNode;
    if (routeBroken) {
        body = (
            <div className="album-view--placeholder">
                <span className="album-view--placeholder-icon">
                    <SvgAsset iconName="album" />
                </span>
                <p className="album-view--placeholder-desc">{BROKEN_ROUTE_TEXT}</p>
            </div>
        );
    } else if (loading) {
        body = <Loading text="正在加载专辑…" />;
    } else if (songs.length === 0) {
        body = (
            <div className="album-view--placeholder">
                <span className="album-view--placeholder-icon">
                    <SvgAsset iconName="album" />
                </span>
                <h2 className="album-view--placeholder-title">{model.title}</h2>
                <p className="album-view--placeholder-desc">{EMPTY_TEXT}</p>
                <button
                    type="button"
                    className="album-view--primary"
                    onClick={() => {
                        void retry();
                    }}
                >
                    重试
                </button>
            </div>
        );
    } else {
        body = (
            <MusicList
                musicList={songs}
                /**
                 * 只传歌单身份，不传 `type`。
                 *
                 * `MusicList` 用 `musicSheet` 判断「能不能从这个歌单删歌」：
                 * 专辑是平台侧内容，本地没有这张歌单的行 —— 显式传 `canRemoveSongs={false}`，
                 * 否则它会走「没有 type 就当本地歌单」的历史推断，在每行右侧
                 * 画一个点了没反应的垃圾桶（`removeMusicFromSheet` 落不到任何行）。
                 */
                musicSheet={musicSheetIdentity}
                canRemoveSongs={false}
                state={state}
                /**
                 * 多选三件套：直接复用 `MusicList` 的实现（序号列变复选框）。
                 *
                 * `selectedKeys` 每次变更都换一个新 Set（状态更新即新身份），
                 * 配合 `MusicList` 的比较器里对 `selectable` / `selectedKeys`
                 * 的显式比较，勾选与「全选」才会即时反映到列表上。
                 */
                selectable={selecting}
                selectedKeys={selectedKeys}
                onSelectionChange={setSelectedKeys}
                virtualProps={{
                    // 滚动容器是页面自己（`.page-container`），列表跟着它做虚拟滚动
                    getScrollElement() {
                        return document.querySelector("#page-container") as HTMLElement;
                    },
                }}
            />
        );
    }

    return (
        <div id="page-container" className="page-container album-view--container">
            <header className="album-view--header">
                <div className="album-view--cover">
                    <img
                        draggable={false}
                        src={model.artwork || albumImg}
                        onError={setFallbackAlbum}
                        alt={model.title}
                    />
                </div>

                <div className="album-view--info">
                    <h1 className="album-view--title" title={model.title}>
                        {model.title}
                    </h1>

                    <div className="album-view--meta">
                        {/* 平台标识：原生 app icon + 平台名（改造前是品牌色描边的自绘文字胶囊） */}
                        <span className="album-view--platform" title={platformMeta.name}>
                            <PlatformIcon
                                platform={model.platform}
                                size={14}
                                showLabel
                                short={false}
                            />
                        </span>

                        {model.artistNames.length ? (
                            <span className="album-view--meta-item">
                                <span className="album-view--meta-label">歌手：</span>
                                {model.artistNames.map((name, index) => (
                                    <Fragment key={name}>
                                        {index > 0 ? (
                                            <span className="album-view--artist-sep">
                                                {" / "}
                                            </span>
                                        ) : null}
                                        {/* 每个歌手一个链接：`ArtistLink` 的 name 只接单个名字 */}
                                        {/* 专辑页头没有单曲上下文，只能单靠名字解析 */}
                                        <ArtistLink name={name} className="album-view--artist" />
                                    </Fragment>
                                ))}
                            </span>
                        ) : null}

                        {model.publishDate ? (
                            <span className="album-view--meta-item">
                                <span className="album-view--meta-label">发行日期：</span>
                                {model.publishDate}
                            </span>
                        ) : null}

                        {model.company ? (
                            <span className="album-view--meta-item">
                                <span className="album-view--meta-label">唱片公司：</span>
                                {model.company}
                            </span>
                        ) : null}
                    </div>

                    {model.description ? (
                        <div
                            className="album-view--description"
                            data-fold={descriptionFolded ? "true" : "false"}
                            title={descriptionFolded ? "点击展开简介" : "点击收起简介"}
                            onClick={() => {
                                setDescriptionFolded((folded) => !folded);
                            }}
                        >
                            {model.description}
                        </div>
                    ) : null}

                    <div className="album-view--actions">
                        <div
                            role="button"
                            data-type="primaryButton"
                            data-disabled={!model.hasSongs || selecting}
                            title={
                                selecting
                                    ? "批量管理时不能整张播放"
                                    : "播放整张专辑"
                            }
                            onClick={playAll}
                        >
                            <SvgAsset iconName="play" />
                            <span>播放全部</span>
                        </div>
                        <div
                            role="button"
                            data-type="normalButton"
                            data-disabled={!model.hasSongs || selecting}
                            title={
                                selecting
                                    ? "批量管理时不能随机播放"
                                    : "随机播放整张专辑"
                            }
                            onClick={playShuffle}
                        >
                            <SvgAsset iconName="shuffle" />
                            <span>随机播放</span>
                        </div>

                        {/*
                         * 以下是本页新增的两个入口：「收藏」与「批量管理」。
                         *
                         * 都用全局 `data-type="normalButton"` 的胶囊样式（与歌单页
                         * `SheetActions` 完全一致），不另造一套视觉 —— 同样是
                         * 「页头的一组次要动作」，长得不一样用户会以为行为不一样。
                         */}
                        {selecting ? (
                            <>
                                <div
                                    role="button"
                                    data-type="normalButton"
                                    data-disabled={!model.hasSongs}
                                    title={allSelected ? "取消全选" : "全选"}
                                    onClick={selectAllOrNot}
                                >
                                    <SvgAsset iconName="check" />
                                    <span>{allSelected ? "取消全选" : "全选"}</span>
                                </div>
                                <div
                                    role="button"
                                    data-type="normalButton"
                                    title="退出批量管理"
                                    onClick={exitSelecting}
                                >
                                    <SvgAsset iconName="x-mark" />
                                    <span>取消</span>
                                </div>
                                <div
                                    role="button"
                                    data-type="normalButton"
                                    data-disabled={!selectedSongs.length}
                                    title="把选中的歌曲添加到我的歌单"
                                    onClick={favoriteSelected}
                                >
                                    <SvgAsset iconName="heart" />
                                    <span>收藏选中({selectedSongs.length})</span>
                                </div>
                                <div
                                    role="button"
                                    data-type="normalButton"
                                    data-disabled={!selectedSongs.length}
                                    title="把选中的歌曲加入下载队列"
                                    onClick={downloadSelected}
                                >
                                    <SvgAsset iconName="array-download-tray" />
                                    <span>下载选中({selectedSongs.length})</span>
                                </div>
                            </>
                        ) : (
                            <>
                                <div
                                    role="button"
                                    data-type="normalButton"
                                    data-disabled={!model.hasSongs}
                                    title="把这张专辑添加到我的歌单（可选已有歌单或新建）"
                                    onClick={favoriteAlbum}
                                >
                                    <SvgAsset iconName="heart" />
                                    <span>收藏</span>
                                </div>
                                <div
                                    role="button"
                                    data-type="normalButton"
                                    data-disabled={!model.hasSongs}
                                    title="批量管理：勾选歌曲后收藏或下载"
                                    onClick={() => {
                                        setSelecting(true);
                                        // 进多选时从零开始，不继承上一次的选中
                                        setSelectedKeys(new Set<string>());
                                    }}
                                >
                                    <SvgAsset iconName="check-circle" />
                                    <span>批量管理</span>
                                </div>
                            </>
                        )}

                        {/* 计数用实际拿到的曲目数，而不是平台声明的 total */}
                        {model.songCount > 0 ? (
                            <span className="album-view--count">
                                {selecting
                                    ? `已选 ${selectedSongs.length} / 共 ${model.songCount} 首`
                                    : `共 ${model.songCount} 首`}
                            </span>
                        ) : null}
                    </div>
                </div>
            </header>

            <section className="album-view--body">{body}</section>
        </div>
    );
}
