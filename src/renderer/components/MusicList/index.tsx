import {
    ColumnDef,
    createColumnHelper,
    flexRender,
    getCoreRowModel,
    getSortedRowModel,
    SortingState,
    useReactTable,
} from "@tanstack/react-table";

import "./index.scss";
import { secondsToDuration } from "@/common/time-util";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import trackPlayer from "@renderer/core/track-player";
import Condition from "../Condition";
import Empty from "../Empty";
import MusicFavorite from "../MusicFavorite";
import { localPluginName, RequestStateCode } from "@/common/constant";
import BottomLoadingState from "../BottomLoadingState";
import {
    IContextMenuItem,
    hideContextMenu,
    showContextMenu,
    showCustomContextMenu,
} from "../ContextMenu";
import { getInternalData, isSameMedia } from "@/common/media-util";
import {
    CSSProperties,
    createContext,
    memo,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { showModal } from "../Modal";
import { showPanel } from "../Panel";
import useVirtualList from "@/hooks/useVirtualList";
import hotkeys from "hotkeys-js";
import Downloader from "@/renderer/core/downloader";
import { toast } from "react-toastify";
import SwitchCase from "../SwitchCase";
import SvgAsset from "../SvgAsset";
import DefaultCover from "../DefaultCover";
import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import { startDrag } from "../DragReceiver";
import MusicListRow, { type MusicListDropEdge } from "./row";
import { MUSIC_LIST_DRAG_TAG, moveListItemBefore, moveListItemTo } from "./drop-target";
import { createRowDragHandlers } from "./row-drag";
import { i18n } from "@/shared/i18n/renderer";
import isLocalMusic from "@/renderer/utils/is-local-music";
import AppConfig from "@shared/app-config/renderer";
import { shellUtil } from "@shared/utils/renderer";
import ArtistLinks from "../ArtistLinks";
import PlatformIcon from "../PlatformIcon";
import {
    buildAlbumPath,
    buildArtistPath,
    resolveArtist,
    toSheetPlatform,
} from "@/renderer/core/artist";
import { useNavigate } from "react-router-dom";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import type { IAppConfig } from "@/types/app-config";
import { downloadSongArtwork } from "@/renderer/utils/download-artwork";
import {
    resolveAlbumMenuTarget,
    resolveSongCopyTitle,
} from "./context-menu-actions";
import {
    clampMusicListColumnWidth,
    decodeMusicListColumnWidths,
    encodeMusicListColumnWidths,
    EXTRA_COLUMNS_HEAVY_WIDTH,
    MUSIC_LIST_COLUMN_WIDTHS_CONFIG_KEY,
    resetAllMusicListColumnWidths,
    resetMusicListColumnWidth,
    resolveResizableMusicListColWidths,
    type MusicListColumnWidthOverrides,
} from "./columns";

interface IMusicListProps {
    /** 展示的播放列表 */
    musicList: IMusic.IMusicItem[];
    /** 实际的播放列表 */
    getAllMusicItems?: () => IMusic.IMusicItem[];
    /** 音乐列表所属的歌单信息 */
    musicSheet?: IMusic.IMusicSheetItem;
    // enablePagination?: boolean; // 分页/虚拟长列表
    state?: RequestStateCode; // 网络状态
    doubleClickBehavior?: "replace" | "normal"; // 双击行为
    onPageChange?: (page?: number) => void; // 分页
    /** 虚拟滚动参数 */
    virtualProps?: {
        offsetHeight?: number | (() => number); // 距离顶部的高度
        getScrollElement?: () => HTMLElement; // 滚动
        fallbackRenderCount?: number;
    };
    containerStyle?: CSSProperties;
    hideRows?: Array<
        "like" | "index" | "title" | "artist" | "album" | "duration" | "platform"
    >;
    /** 允许拖拽 */
    enableDrag?: boolean;
    /** 拖拽结束 */
    onDragEnd?: (newMusicList: IMusic.IMusicItem[]) => void;
    /** context */
    contextMenu?: IContextMenuItem[];
    /** 是否开启多选模式（开启后在序号列显示复选框） */
    selectable?: boolean;
    /** 已选中的歌曲 key（`platform:id`） */
    selectedKeys?: Set<string>;
    /** 选中变化回调 */
    onSelectionChange?: (keys: Set<string>) => void;
    /**
     * 是否在歌名后标注**来源平台角标**。
     *
     * 只给「多个平台的结果拼成一个列表」的场景用（搜索页）：跨平台同名歌曲
     * 不做去重，不标来源时两行看起来一模一样，用户无从分辨该播哪个。
     *
     * 不传 / `false` 时列定义与历史完全一致 —— 歌单页、播放队列这些
     * 来源单一的地方不受影响。
     */
    showSourcePlatform?: boolean;
    /**
     * 是否允许从本歌单删除歌曲（行内垃圾桶按钮 + 右键菜单「从歌单中删除」）。
     *
     * 由上层（`MusicSheetlikeView`）按「歌单是否真实存在 + 是否订阅语义
     * （`type` 与 `aggregateMode` 共同决定）」算好后传入。
     * **不传时保持历史推断**（`local` / 无 type 的历史数据可删），
     * 所以搜索页、播放列表这些不带歌单上下文的调用方行为不变。
     */
    canRemoveSongs?: boolean;
    /**
     * 追加在末尾的列（下载页 / 本地音乐页用来展示文件信息）。
     *
     * **不传时行为与历史版本完全一致**（列、列宽、滚动方式都不动）。
     *
     * 传了之后有三点差异，都是「多出列 → 必然放不下」的连带处理：
     * 1. 追加在内置列之后，且**不受**「列显隐」配置
     *    （`normal.musicListColumnsShown`）影响 —— 那个配置只描述内置列；
     * 2. 内置的歌曲名 / 操作 / 专辑列宽度收紧，给新列腾位置；
     * 3. 表格改用「全 px + `width: 100%`」的宽度口径，并允许横向滚动。
     *    原来靠专辑列的 `100%` 吸收剩余宽度，多列时它会抢掉本该给自己的份额，
     *    把后面的列直接挤出可视区。
     *
     * 注意：数组身份要稳定（调用方用 `useMemo`），否则列表每次渲染都会重建列模型。
     */
    extraColumns?: ColumnDef<IMusic.IMusicItem, any>[];
}

/**
 * 生成一首歌的选中 key。
 *
 * @param item 歌曲
 * @returns `platform:id`
 */
export function getMusicSelectionKey(item: IMusic.IMusicItem): string {
    return `${item.platform}:${item.id}`;
}

/**
 * 「能不能从**这个歌单**里删歌」的统一判定（行内垃圾桶 + 右键菜单共用）。
 *
 * 判定顺序：
 * 1. 没有歌单上下文（搜索页 / 播放队列等）→ 否；
 * 2. 「我喜欢」→ 否（那里取消收藏就等于从歌单移除，再给一个垃圾桶是重复动作）；
 * 3. 上层给了 `canRemoveSongs` 就**只**听它的 —— `MusicSheetlikeView` 已按
 *    「歌单是否真实存在 + 是否订阅语义（`type` 与 `aggregateMode` 共同决定）」
 *    算好：虚拟歌单 / `subscribed` / `aggregate + subscribe` 一律 `false`，
 *    `local` / `favorite` / `aggregate + snapshot` 为 `true`；
 * 4. 没给时退回历史推断（`local` / 无 `type` 的历史数据可删）。
 *
 * @param musicSheet 当前列表所属的歌单（不带歌单语义的场景为 `undefined`）
 * @param canRemoveSongs 上层算好的能力（`undefined` = 上层没给）
 * @returns 能否从该歌单移除歌曲
 */
function resolveCanRemoveFromSheet(
    musicSheet?: IMusic.IMusicSheetItem,
    canRemoveSongs?: boolean,
): boolean {
    if (!musicSheet) {
        return false;
    }
    if (musicSheet.id === defaultSheet.id) {
        return false;
    }
    if (typeof canRemoveSongs === "boolean") {
        return canRemoveSongs;
    }
    return !musicSheet.type || musicSheet.type === "local";
}

/**
 * 起播前标记「这次播放来自哪个歌单」。
 *
 * 回响的「常听歌单」只认 `context === "sheet"` + `contextId`；不标记的话
 * 所有歌单播放都会被归成 `queue`，统计项永远为空。**切歌时不要重置**
 * （队列里的歌会逐个结算，重置了就只剩第一首算进歌单）。
 *
 * @param musicSheet 当前列表所属的歌单
 */
function markSheetPlayContext(musicSheet?: IMusic.IMusicSheetItem): void {
    if (musicSheet?.id) {
        trackPlayer.setPlayContext({ type: "sheet", sheetId: musicSheet.id });
    }
}

/**
 * 右键菜单要操作的列表**来源**。
 *
 * 决定「从歌单中删除」项出不出、删到哪张歌单，以及「删除」是删歌还是删队列项。
 * 曾经这里传的是 `sheetType?: string`，而调用方实际塞的是 `musicSheet.id`（nanoid），
 * 于是 `sheetType !== "subscribed"` 永远成立 → 订阅歌单右键仍能删歌。
 * 现在改成结构化入参，判定只走 `canRemoveSongs`，不再拿 id 去比字面量。
 */
export interface IMusicContextMenuSource {
    /** 当前列表所属的歌单（不带歌单语义的场景为 `undefined`） */
    musicSheet?: IMusic.IMusicSheetItem;
    /**
     * 上层算好的「能不能从这个歌单删歌」（`undefined` = 上层没给，走历史推断）。
     *
     * 已通过 `table.options.meta` 贯通到行内按钮，这里复用同一口径。
     */
    canRemoveSongs?: boolean;
    /** 这是播放队列（`true` 时「删除」= 从队列移除当前项，而不是从歌单移除） */
    isPlayQueue?: boolean;
    /**
     * 路由跳转函数（右键菜单里「作者 / 专辑」点击用）。
     *
     * `showMusicContextMenu` 是普通函数、拿不到 `useNavigate`，所以由调用方
     * （`MusicList` / 播放队列面板）在打开菜单时把自己的 `navigate` 传进来。
     * 不传时「作者 / 专辑」仍显示但点击不跳转（安全降级）。
     */
    navigate?: (path: string) => void;
}

/**
 * 多选状态上下文。
 *
 * 列定义是模块级常量（`columnDef`），改造成本高且容易破坏现有表格行为，
 * 所以用 Context 把选中状态注入到序号列的单元格里。
 */
const SelectionContext = createContext<{
    selectable: boolean;
    selectedKeys: Set<string>;
    toggle: (item: IMusic.IMusicItem) => void;
} | null>(null);

/**
 * 序号列单元格：多选模式显示复选框，否则显示行号。
 *
 * @param props 行号与当前行数据
 * @returns 单元格内容
 */
function IndexCell(props: { index: number; item: IMusic.IMusicItem }) {
    const { index, item } = props;
    const selection = useContext(SelectionContext);

    if (!selection?.selectable) {
        return <>{index}</>;
    }

    const key = getMusicSelectionKey(item);
    return (
        <input
            type="checkbox"
            className="music-list--checkbox"
            checked={selection.selectedKeys.has(key)}
            onClick={(event) => event.stopPropagation()}
            onChange={() => selection.toggle(item)}
        />
    );
}

/**
 * 能**真正打开**专辑页的平台。
 *
 * ⚠️ 与 `RESOLVABLE_PLATFORMS`（wy/tx/kg/kw/qishui）**不是一回事**：
 * 那个集合说的是「专辑页路由接受哪些平台」，而这个常量说的是「平台适配器有没有
 * `getAlbumDetail` 实现」。实测 `kg` / `qishui` 两家**没有**实现
 * （见 `adapters/kg.ts`、`adapters/qishui.ts`），主进程 `performGetAlbumDetail`
 * 会回一个 `title: ""` 的空专辑 —— 用户点进去只看到空页面，等于死按钮。
 *
 * 所以这里只放三家。等 kg / qishui 补上 `getAlbumDetail`，往数组里加 key 即可。
 */
const ALBUM_DETAIL_PLATFORMS: readonly SheetPlatform[] = ["wy", "tx", "kw"];

/**
 * 专辑列单元格：能跳专辑页时渲染成可点文字，否则**保持纯文本**。
 *
 * ## 为什么单独是个组件
 *
 * `columnDef` 是模块级常量，里面的 `cell` 是普通函数而不是组件，拿不到
 * `useNavigate`。只有落成组件才能跳路由。
 *
 * ## 为什么不用 `ArtistLink`
 *
 * `ArtistLink` 走的是「按名字异步搜歌手」：有 loading 态、失败态、还要打三个平台的请求。
 * 专辑不一样 —— **专辑 id 就在行数据里**（`IRemoteSong.albumId`），`navigate` 是同步的，
 * 不需要任何异步状态。所以这里直写一个 `<button>`。
 *
 * ## 可点的三个必要条件（任一不满足就退回纯文本）
 *
 * 1. `album` 有名字（空名没有可点的语义）；
 * 2. `albumId` 是非空字符串 —— 适配器产的 `IRemoteSong` 全都带（wy/tx/kg/kw/qishui
 *    的歌曲映射函数里都有 `albumId`，实测覆盖率 10/10）；缺它的是**另外几类数据**：
 *    本地音乐、`.mdc` 缓存歌曲、第三方插件源、以及早期导入的残缺行。
 *    这类行在同一张列表里很常见，所以「不可点」是**主分支之一**，样式不能露馅；
 * 3. `platform` 在 `ALBUM_DETAIL_PLATFORMS` 里（有 `getAlbumDetail` 实现的那三家）。
 *
 * 不满足时**必须**保持纯文本：否则会出现「有 hover、有指针光标、点了没反应/空白」的死按钮。
 */
function AlbumCell(props: {
    /** 专辑名（列 accessor 的值） */
    album?: string;
    /** 专辑 id（媒体库自带的，不需要再搜） */
    albumId?: string;
    /** 行数据的平台 */
    platform?: string;
    /** 歌曲封面：拿不到专辑封面时用它做专辑页头图兜底 */
    artwork?: string;
}) {
    const { album, albumId, platform, artwork } = props;
    const navigate = useNavigate();

    const title = album?.trim();
    const id = albumId?.trim();
    const sheetPlatform = toSheetPlatform(platform);
    const albumPlatform =
        sheetPlatform && ALBUM_DETAIL_PLATFORMS.includes(sheetPlatform)
            ? sheetPlatform
            : undefined;

    // 不可点：与本次改动前的输出完全一致（`<span title={album}>{album}</span>`）
    if (!title || !id || !albumPlatform) {
        return <span title={album}>{album}</span>;
    }

    return (
        <button
            type="button"
            /**
             * 直接复用歌手名那套视觉（`.components--artist-link`）：平时就是普通文字，
             * hover 才浮出主题色下划线。**故意不写第二份样式** —— 两者在全站是同一类
             * 交互（点文本 → 进详情页），视觉一旦分叉，用户就会以为它们行为不同。
             * 该类名来自 `components/ArtistLink/index.scss`，是纯类选择器、不绑定组件，
             * 且 `ArtistLinks`（标题列）已经把它带进了本页面的样式表。
             */
            className="components--artist-link"
            title={`查看专辑：${title}`}
            onClick={(event) => {
                // 行本身有单击选中 / 双击播放，点专辑名不能顺带触发它们
                event.stopPropagation();
                event.preventDefault();
                navigate(buildAlbumPath({ platform: albumPlatform, id, title, artwork }));
            }}
        >
            {title}
        </button>
    );
}

interface ITitleCellProps {
    title?: string;
    artwork?: string;
    artist?: string;
    /** 行的平台 key，用于来源角标 */
    platform?: string;
    /**
     * 是否在歌名后标注来源平台角标。
     *
     * 列定义是模块级常量、拿不到组件 props，所以这里靠「组件内 `columns`
     * 覆盖 cell 时多传一个 prop」来实现，而不是再加一层 Context ——
     * 加 Context 会把整棵树缩进一层，几百行的纯缩进 diff 掩盖真实改动。
     */
    showSourcePlatform?: boolean;
}

/**
 * 标题单元格：封面 + 歌名（+ 可选来源平台角标） + 歌手。
 *
 * 抽成组件是为了让「组件内覆盖 cell」能复用同一段 JSX —— 否则要么复制一份
 * 一模一样的模板，要么就在 Context 里绕。
 *
 * @param props 行数据里与标题相关的字段
 * @returns 单元格内容
 */
function TitleCell(props: ITitleCellProps) {
    const { title, artwork, artist, platform, showSourcePlatform } = props;

    return (
        <div className="music-list-title">
            <div className="music-list-title--cover" data-empty={!artwork}>
                {artwork ? (
                    <img src={artwork} alt="" loading="lazy" draggable={false} />
                ) : (
                    <DefaultCover variant="song" />
                )}
            </div>
            <div className="music-list-title--text-group">
                <span className="music-list-title--text-row">
                    <span className="music-list-title--text" title={title}>
                        {title}
                    </span>
                    {/* 来源角标：`platform` 是插件名等未知 key 时组件自己返回 null */}
                    {showSourcePlatform ? (
                        <PlatformIcon
                            className="music-list-title--source"
                            platform={platform}
                            size={14}
                        />
                    ) : null}
                </span>
                {/*
                 * 歌手名可点击进歌手页。
                 *
                 * 外层 `span` 与 `title` 属性**必须保留**：`index.scss` 的
                 * `text-overflow: ellipsis` / 字号 / 次级色都挂在
                 * `.music-list-title--artist` 上，换成别的容器整行排版就散了。
                 * `ArtistLink` 自身是 `type="button"` 且点击时 `stopPropagation`，
                 * 所以行上的双击播放 / 右键菜单不会被子元素的点击带出来。
                 */}
                <span className="music-list-title--artist" title={artist}>
                    <ArtistLinks artist={artist} songTitle={title} />
                </span>
            </div>
        </div>
    );
}

const columnHelper = createColumnHelper<IMusic.IMusicItem>();
const columnDef: ColumnDef<IMusic.IMusicItem>[] = [

    columnHelper.accessor((_, index) => index + 1, {
        cell: (info) => (
            <IndexCell index={info.getValue() as number} item={info.row.original} />
        ),
        /**
         * 表头在 `_MusicList` 里按当前列表长度改写成「共 N 首」。
         *
         * 列定义是模块级常量（拿不到列表数据），所以这里留一个占位 `"#"`，
         * 由组件内 `columns` 的 `useMemo` 覆盖 `header`（保持列本体不变，
         * 避免每行每列都重建）。留 `"#"` 而不是空串，是为了让"没被覆盖"这种
         * 异常状态一眼看得出来。
         */
        header: "#",
        id: "index",
        /**
         * 宽度必须同时装得下**四位数行号**与「共 N 首」表头：
         *
         * - 行号：13px 字号下 4 个数字约 29px；
         * - 表头：12px 字号下「共 1234 首」约 58~60px（CJK 字体里数字也可能按 0.6em
         *   渲染，按 60px 算），本列 th 的左右 padding 收到 8px
         *   （见 index.scss 的 `th[data-id="index"]`）后需要 60 + 16 = 76px。
         *
         * 取 88 而不是 76：多留 12px 余量，避免用户换成宽字体后「首」字被裁。
         * 表格是 `table-layout: fixed` + 末尾弹性列，宽度只从专辑列里借，不会挤压歌名列。
         * 改动前是 56（只够四位数行号）。
         *
         * 注意：这里的 `size` 是**唯一生效**的宽度来源，`colgroup > col` 直接读它；
         * 改这个值不用同步别处。
         */
        minSize: 88,
        maxSize: 88,
        size: 88,
        enableResizing: false,
        /**
         * 序号列不参与排序。
         *
         * 表头现在是「共 N 首」，点它排序既没有语义，还会点亮右侧的排序箭头，
         * 那个绝对定位的箭头正好压住「首」字。
         */
        enableSorting: false,
    }),
    columnHelper.accessor("title", {
        /**
         * **显式 id 是必需的，不是多余**。
         *
         * 组件内的 `columns` 是在 `columnDef`（**列定义数组**）上做覆盖的，
         * 不是 tanstack 实例化后的 Column 对象 —— 定义里的身份只有 `id` 或
         * `accessorKey`，而 `column.id` 对 `accessor("title")` 是 `undefined`
         * （`accessorKey` 不等于 `id`）。不写这一行，下面「按 `column.id === "title"`
         * 覆盖 cell」的分支永远不成立，来源平台角标永远不出现。
         */
        id: "title",
        header: () => i18n.t("media.media_title"),
        /**
         * 宽度说明：表格 `table-layout: fixed` 会把**剩余宽度摊给没有宽度的列**。
         * 之前这里用 `fr`（被渲染成 `width: fr*100%`，3:2:1 ≈ 50%/33%/17%），
         * 导致标题过宽、时长列右侧一大片空白。现在改成固定 px，剩余宽度统一给
         * 弹性列吸收（见 `./columns.ts` 的 `resolveResizableMusicListColWidths`），各列宽才真正可控。
         *
         * **340**：用户要求「标题列默认宽度较实测 679 减少 50%」。
         * 1024 窄窗口下如果放不下，允许表格横向滚动（不压窄任何列）。
         */
        size: 340,
        maxSize: 420,
        minSize: 200,
        /**
         * 标题单元格：封面 + 歌名。
         *
         * 参照网易云歌单页：行加高后左边的封面给了"这是哪首"的直观锚点，
         * 纯文字列表在长列表里很难扫。
         *
         * 真正的模板在 `TitleCell` 里 —— 组件内的 `columns` 会在需要标注
         * 来源平台时覆盖这个 `cell` 并多传一个 `showSourcePlatform`，
         * 两边共用同一段 JSX。
         */
        cell: (info) => (
            <TitleCell
                title={info.getValue()}
                artwork={info.row.original?.artwork}
                artist={info.row.original?.artist}
                platform={info.row.original?.platform}
            />
        ),
    }),

    /**
     * 行尾操作区。
     *
     * 收藏常驻，下载/添加/更多平时隐藏，鼠标移到这一行才淡入 ——
     * 一列塞四个按钮会让列表显得很吵，参考稿也是这么收的。
     */
    columnHelper.display({
        id: "ops",
        /**
         * 操作列宽度：**必须装得下 4 个悬停按钮 + 收藏**。
         *
         * 实测内容宽度（`index.scss` 的 `.music-list-ops` / `--hover`）：
         * 收藏 18px + 两者间距 6px + 4 个 24px 按钮 + 3 个 6px 间距 = **138px**；
         * 单元格左右 padding 12+12 = 24px（`document/styles/tables.scss`）→ **162px**。
         *
         * 之前写 160（差 2px）在默认列下勉强看不出，但「追加了额外列」的模式会把
         * 操作列压到 140（见 `EXTRA_MODE_HEAVY_SIZES` 的历史值），♥️ 直接被裁掉一截
         * —— 用户看到的「合并后行尾♥️显示不全」就是这条。
         *
         * 取 168 = 162 + 6，给「字体放大 / 主题描边」留余量。`td` 是 `overflow: hidden`，
         * 宽度不够时 flex 的 `justify-content: flex-end` 会从**左边**裁 —— 恰好裁掉 ♥️。
         */
        size: 168,
        minSize: 168,
        maxSize: 168,
        cell: (info) => {
            const tableMeta = info.table.options.meta as
                | {
                    musicSheet?: IMusic.IMusicSheetItem;
                    canRemoveSongs?: boolean;
                    enableDrag?: boolean;
                    onMoveRow?: (fromIndex: number, beforeN: number) => void;
                    musicListLength?: number;
                }
                | undefined;
            return (
                <RowOperations
                    item={info.row.original}
                    musicSheet={tableMeta?.musicSheet}
                    canRemoveSongs={tableMeta?.canRemoveSongs}
                    enableDrag={tableMeta?.enableDrag}
                    onMoveRow={tableMeta?.onMoveRow}
                    musicListLength={tableMeta?.musicListLength}
                    rowIndex={info.row.index}
                />
            );
        },
        enableResizing: false,
        enableSorting: false,
    }),
    columnHelper.accessor("album", {
        header: () => i18n.t("media.media_type_album"),
        /**
         * 专辑列默认宽度 **240**（用户要求「加宽一倍」：历史值 120）。
         *
         * 专辑名通常比歌名长、又常被截断，200 以下的宽度几乎只能看清前几个字。
         * 歌名列缩短腾出的空间给到这里；两列都缩过/拖过时仍由 `./columns.ts`
         * 保证列宽之和贴住容器。
         */
        size: 240,
        maxSize: 400,
        minSize: 60,
        /**
         * 专辑名可点进专辑页（`/main/album/:platform/:id`）。
         *
         * 判定与降级全部收在 `AlbumCell` 里 —— `cell` 这里是**普通函数**（不是组件），
         * 拿不到 `useNavigate`，所以必须落成一个组件才能跳路由。
         */
        cell: (info) => {
            const item = info.row.original;
            return (
                <AlbumCell
                    album={info.getValue()}
                    // `IMusicItem` 有索引签名，`albumId` 读出来是 `any`，必须显式收窄
                    albumId={typeof item?.albumId === "string" ? item.albumId : undefined}
                    platform={item?.platform}
                    artwork={item?.artwork}
                />
            );
        },
    }),
    columnHelper.accessor("duration", {
        header: () => i18n.t("media.media_duration"),
        /**
         * 只放 `02:46`：13px 字号下 5 个字符约 33px，单元格左右 padding 12+12=24px，
         * 合计约 57px；取 62 留 5px 余量。fr 从 1/6（≈17%≈170px）压到 7%（≈70px），
         * 消掉右侧那片空白。
         */
        size: 62,
        maxSize: 72,
        minSize: 56,
        cell: (info) =>
            info.getValue() ? secondsToDuration(info.getValue()) : "--:--",
    }),
];

/** 行高必须和 tables.scss 里 tbody 的 $row-height 保持一致（4rem × 13px） */
/**
 * 「移动歌曲」的**非模态**输入浮层。
 *
 * 由 `showCustomContextMenu` 渲染在 `ContextMenu` 的绝对定位容器里：**无遮罩、
 * 不锁滚动** —— 用户可以一边滚歌单一边看序号，再输入目标位置。
 *
 * ## 为什么根节点要 `stopPropagation`
 *
 * `ContextMenu` 在 `window` 上挂了 `click` 关闭监听（点页面任意处关掉浮层）。
 * 若浮层内不拦截冒泡，点输入框 / 按钮时会被当成「点了外部」直接关掉，输入框
 * 根本没法用。所以根节点的 `onMouseDown` / `onClick` / `onKeyDown` 全部拦截冒泡。
 *
 * 序号按**当前可见列表**（1-based）计；确认后由上层 `onMoveRow` 调用
 * `moveListItemBefore` → `onDragEnd` 落库（与拖拽同口径，过滤态安全）。
 */
function MoveMusicPrompt(props: {
    fromIndex: number;
    total: number;
    onConfirm: (beforeN: number) => void;
    onCancel: () => void;
}) {
    const { fromIndex, total, onConfirm, onCancel } = props;
    const [value, setValue] = useState<string>(String(fromIndex + 1));
    const [invalid, setInvalid] = useState(false);

    /** 拦截冒泡：防止 `ContextMenu` 的 window click 监听把浮层关掉 */
    const stopAll = (event: React.SyntheticEvent) => {
        event.stopPropagation();
    };

    const submit = () => {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > total) {
            setInvalid(true);
            return;
        }
        setInvalid(false);
        onConfirm(parsed);
    };

    return (
        <div
            style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8, fontSize: 12 }}
            onMouseDown={stopAll}
            onClick={stopAll}
            onKeyDown={stopAll}
        >
            <div style={{ opacity: 0.75 }}>
                {i18n.t("music_list_context_menu.move_song_current", {
                    current: fromIndex + 1,
                    total,
                })}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span>{i18n.t("music_list_context_menu.move_song_before_prefix")}</span>
                <input
                    autoFocus
                    inputMode="numeric"
                    type="text"
                    value={value}
                    aria-label={i18n.t("music_list_context_menu.move_song_before_label")}
                    onChange={(event) => {
                        setValue(event.target.value.replace(/[^0-9]/g, ""));
                        setInvalid(false);
                    }}
                    onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === "Enter") {
                            event.preventDefault();
                            submit();
                        } else if (event.key === "Escape") {
                            event.preventDefault();
                            onCancel();
                        }
                    }}
                    style={{
                        width: 52,
                        padding: "3px 6px",
                        borderRadius: 4,
                        border: invalid
                            ? "1px solid #e5484d"
                            : "1px solid rgba(128,128,128,0.45)",
                        background: "transparent",
                        color: "inherit",
                        fontSize: 13,
                        textAlign: "center",
                        outline: "none",
                    }}
                />
                <span>{i18n.t("music_list_context_menu.move_song_before_suffix")}</span>
            </div>
            {invalid ? (
                <div style={{ fontSize: 11, color: "#e5484d" }}>
                    {i18n.t("music_list_context_menu.move_song_invalid", { total })}
                </div>
            ) : null}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button
                    type="button"
                    onClick={(event) => {
                        event.stopPropagation();
                        onCancel();
                    }}
                    style={{
                        padding: "4px 12px",
                        borderRadius: 4,
                        border: "1px solid rgba(128,128,128,0.45)",
                        background: "transparent",
                        color: "inherit",
                        cursor: "pointer",
                        fontSize: 13,
                    }}
                >
                    {i18n.t("common.cancel")}
                </button>
                <button
                    type="button"
                    onClick={(event) => {
                        event.stopPropagation();
                        submit();
                    }}
                    style={{
                        padding: "4px 12px",
                        borderRadius: 4,
                        border: "none",
                        background: "var(--listActiveColor, #3b82f6)",
                        color: "#fff",
                        cursor: "pointer",
                        fontSize: 13,
                    }}
                >
                    {i18n.t("common.confirm")}
                </button>
            </div>
        </div>
    );
}

/**
 * 行尾操作区。
 *
 * 收藏常驻；下载/添加/更多默认隐藏，鼠标悬停整行时才淡入。
 * 「更多」走通用右键菜单：播放 / 下一首播放 / 查看评论 / 移动歌曲（仅可编辑歌单）。
 */
function RowOperations(props: {
    item: IMusic.IMusicItem;
    musicSheet?: IMusic.IMusicSheetItem;
    /**
     * 上层算好的「能不能从这个歌单删歌」。
     *
     * `undefined` = 上层没给（搜索结果 / 播放列表等不带歌单语义的场景），走下面的历史推断。
     */
    canRemoveSongs?: boolean;
    /** 该歌单是否支持拖动排序（手柄只在支持时出现） */
    enableDrag?: boolean;
    /** 当前行在表格里的下标（拖拽源需要） */
    rowIndex?: number;
    /** 把某行移到「第 N 首之前」（N 为 1-based 可见列表序号）；有值且可拖拽时才出「移动歌曲」 */
    onMoveRow?: (fromIndex: number, beforeN: number) => void;
    /** 当前可见列表总数（浮层「共 N 首」用） */
    musicListLength?: number;
}) {
    const {
        item,
        musicSheet,
        canRemoveSongs,
        enableDrag,
        rowIndex,
        onMoveRow,
        musicListLength,
    } = props;

    /**
     * 「删除」只在**可删除的歌单**里出现（判定见 `resolveCanRemoveFromSheet`）。
     *
     * 行内垃圾桶与右键菜单共用这一个口径，避免两处各写一份「谁能删」而走样。
     */
    const removableSheetId = resolveCanRemoveFromSheet(musicSheet, canRemoveSongs)
        ? (musicSheet?.id ?? null)
        : null;

    const openMore = (event: React.MouseEvent) => {
        event.stopPropagation();
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        showContextMenu({
            menuItems: [
                {
                    icon: "play",
                    title: "播放",
                    onClick: () => {
                        markSheetPlayContext(musicSheet);
                        trackPlayer.playMusicWithReplaceQueue([item], undefined, { source: "context_menu" });
                    },
                },
                {
                    icon: "list-bullet",
                    title: "下一首播放",
                    onClick: () => {
                        trackPlayer.addNext(item);
                    },
                },
                {
                    icon: "chat-bubble-left-ellipsis",
                    title: "查看评论",
                    onClick: () => {
                        showPanel("MusicComment", { musicItem: item, coverHeader: true });
                    },
                },
                {
                    icon: "list-bullet",
                    title: i18n.t("music_list_context_menu.move_song"),
                    // 仅可编辑歌单（与拖拽手柄同口径）+ 有落库回调时才出现
                    show: !!enableDrag && typeof onMoveRow === "function",
                    onClick: () => {
                        const fromIndex = rowIndex;
                        const moveRow = onMoveRow;
                        if (typeof fromIndex !== "number" || !moveRow) {
                            return;
                        }
                        const total = musicListLength ?? 0;
                        /**
                         * 用 setTimeout(0) 延后到**本轮事件派发结束**再切到自定义浮层。
                         *
                         * `ContextMenu` 在 window 上挂了 `click` 关闭监听；当前这次点击
                         * （选中「移动歌曲」）会冒泡到 window 把菜单清空。若在同一个点击里
                         * 直接 `showCustomContextMenu`，会「刚设好就被同一次点击关掉」。
                         * 宏任务（setTimeout）晚于整轮事件派发，因此不会被这次点击波及。
                         */
                        setTimeout(() => {
                            showCustomContextMenu({
                                x: rect.right,
                                y: rect.bottom,
                                width: 240,
                                height: 110,
                                component: (
                                    <MoveMusicPrompt
                                        fromIndex={fromIndex}
                                        total={total}
                                        onCancel={() => hideContextMenu()}
                                        onConfirm={(beforeN) => {
                                            hideContextMenu();
                                            moveRow(fromIndex, beforeN);
                                        }}
                                    />
                                ),
                            });
                        }, 0);
                    },
                },
            ],
            x: rect.right,
            y: rect.bottom,
        });
    };

    return (
        <div className="music-list-ops">
            <MusicFavorite musicItem={item} size={18}></MusicFavorite>
            <div className="music-list-ops--hover">
                {/**
                 * 本地歌曲（`platform === localPluginName`）不再给下载按钮 ——
                 * 文件已经在盘上，再点下载只会重复落一份；在线歌曲行为保持不变。
                 */}
                {!isLocalMusic(item) ? (
                    <button
                        type="button"
                        className="music-list-ops--btn"
                        title="下载"
                        onClick={(e) => {
                            e.stopPropagation();
                            Downloader.startDownload([item]);
                        }}
                    >
                        <SvgAsset iconName="array-download-tray" size={16}></SvgAsset>
                    </button>
                ) : null}
                <button
                    type="button"
                    className="music-list-ops--btn"
                    title="添加到歌单"
                    onClick={(e) => {
                        e.stopPropagation();
                        showModal("AddMusicToSheet", { musicItems: [item] });
                    }}
                >
                    <SvgAsset iconName="plus" size={16}></SvgAsset>
                </button>
                {/**
                 * 拖动排序手柄：只有可编辑的歌单（我喜欢 / 我的收藏 / 本地歌单）才有。
                 *
                 * 用 `draggable` 而不是 pointer 事件：复用 `DragReceiver.startDrag` 的
                 * `dataTransfer` 数据协议（`itemIndex` + `itemTag`），放置区则是**行级**的
                 * `onRowDragOver` / `onRowDrop`（见 `handleRowDragOver`）——
                 * 不再有任何「作为单元格插入行内」的接收器（那会多出一列，让表头铺不满）。
                 */}
                {enableDrag ? (
                    <button
                        type="button"
                        className="music-list-ops--btn music-list-ops--drag"
                        title="按住拖动调整顺序"
                        draggable
                        onClick={(e) => e.stopPropagation()}
                        onDragStart={(e) => {
                            e.stopPropagation();
                            startDrag(e, rowIndex ?? 0, MUSIC_LIST_DRAG_TAG);
                        }}
                    >
                        <svg
                            className="music-list-ops--drag-icon"
                            viewBox="0 0 16 16"
                            aria-hidden="true"
                        >
                            <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
                        </svg>
                    </button>
                ) : null}
                {removableSheetId ? (
                    <button
                        type="button"
                        className="music-list-ops--btn"
                        title="从歌单中删除"
                        onClick={(e) => {
                            e.stopPropagation();
                            void MusicSheet.frontend.removeMusicFromSheet([item], removableSheetId);
                        }}
                    >
                        <SvgAsset iconName="trash" size={16}></SvgAsset>
                    </button>
                ) : null}
                <button
                    type="button"
                    className="music-list-ops--btn"
                    title="更多"
                    onClick={openMore}
                >
                    <SvgAsset iconName="ellipsis-horizontal" size={16}></SvgAsset>
                </button>
            </div>
        </div>
    );
}

const estimizeItemHeight = 4 * 13;

/**
 * **重列**追加列（合计宽度 > {@link EXTRA_COLUMNS_HEAVY_WIDTH}，本地音乐 / 已下载三列）
 * 时收紧的内置列宽度 —— 只压歌名 + 专辑，给文件信息列腾位置。
 *
 * ## ⚠️ 操作列**不在这里**（`ops` 曾经被压到 140，是个 bug）
 *
 * 操作列里是「收藏 + 4 个悬停按钮」，实测需要 162px，压到 140 会把**最左边的 ♥️ 裁掉**
 * （`td` 是 `overflow: hidden`，flex 又是 `justify-content: flex-end`，裁的正是左端）。
 * 用户看到的「合并后行尾爱心显示不全」就是这条 —— 它的列宽固定在 168（见 `columnDef`），
 * **无论有没有额外列都不动**。
 *
 * 只改 `size`：`colgroup > col` 的宽度是**唯一**生效来源（读的就是 `size`）。
 *
 * ## 为什么没有「轻量追加列」的收紧表了
 *
 * 历史上有 `EXTRA_MODE_LIGHT_SIZES`（title 320 / album 84），那是为了在 1050 窗口下
 * **不出现横向滚动**。现在用户要求「专辑列加宽一倍（240）」、「超出容器允许横向滚动」，
 * 轻量模式（「我喜欢」的平台列 56px）不再压缩内置列 —— 否则专辑永远是 84，需求落不了地。
 */
const EXTRA_MODE_HEAVY_SIZES: Record<string, number> = {
    title: 240,
    album: 84,
};

/**
 * 「追加列合计宽度」超过 {@link EXTRA_COLUMNS_HEAVY_WIDTH} 才算**重量级**
 * （本地音乐页的三列 = 404px）。常量与列宽分配逻辑统一收在 `./columns.ts`。
 */

/**
 * 把一段文本写进剪贴板并提示（右键菜单「复制歌曲名」用）。
 *
 * `navigator.clipboard` 在部分环境不可用时会 reject，这里兜住并提示，不让异常冒泡。
 *
 * @param text 要复制的文本
 * @param successMessage 成功提示文案
 */
async function copyTextToClipboard(
    text: string,
    successMessage: string,
): Promise<void> {
    try {
        await navigator.clipboard.writeText(text);
        toast.success(successMessage);
    } catch {
        toast.error("复制失败，请重试");
    }
}

/**
 * 「作者」右键项：按歌手名解析后跳歌手页（复用 `resolveArtist` 的既有解析链路）。
 *
 * @param item 歌曲项（读 artist / title）
 * @param navigate 路由跳转（缺省则不跳，安全降级）
 */
async function openArtistPage(
    item: IMusic.IMusicItem,
    navigate?: (path: string) => void,
): Promise<void> {
    const name = item?.artist?.trim();
    if (!name || !navigate) {
        return;
    }
    try {
        const resolved = await resolveArtist(name, item.title);
        if (!resolved) {
            toast.warn(`没有找到歌手「${name}」`);
            return;
        }
        navigate(buildArtistPath(resolved));
    } catch (error) {
        toast.error(
            `跳转歌手页失败：${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

export function showMusicContextMenu(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    x: number,
    y: number,
    source: IMusicContextMenuSource = {},
) {
    const menuItems: IContextMenuItem[] = [];
    const isArray = Array.isArray(musicItems);
    /**
     * 「从歌单中删除」的落点。
     *
     * 只有真实落库的歌单才有意义 —— 库里的歌单（本地 / 我喜欢 / 订阅 / 聚合）
     * `platform` 一律是 `localPluginName`；平台歌单 / 专辑 / 榜单的 `id` 是平台侧
     * 数字或短串，拿去 `removeMusicFromSheet` 落不到任何行。
     */
    const sheetId =
        source?.musicSheet?.platform === localPluginName
            ? source.musicSheet.id
            : undefined;
    /**
     * 是否显示「从歌单中删除」。
     *
     * **只看上层算好的 `canRemoveSongs`**（`MusicSheetlikeView` 已按
     * 「是否存在 + 是否订阅语义」定好），不再拿 `sheetId` 去比 `"subscribed"` 之类的字面量。
     */
    const canRemoveFromSheet =
        !!sheetId && resolveCanRemoveFromSheet(source?.musicSheet, source?.canRemoveSongs);
    if (!isArray) {
        const song = musicItems;
        const copyTitle = resolveSongCopyTitle(song);
        const albumTarget = resolveAlbumMenuTarget(song, ALBUM_DETAIL_PLATFORMS);
        const artwork = typeof song.artwork === "string" ? song.artwork.trim() : "";
        menuItems.push(
            {
                // 原「ID」项：媒体项没有稳定的对外 ID 接口，用户要的是复制歌名
                title: "复制歌曲名",
                icon: "code-bracket-square",
                show: !!copyTitle,
                onClick() {
                    void copyTextToClipboard(copyTitle, "已复制歌曲名");
                },
            },
            {
                title: `${i18n.t("media.media_type_artist")}: ${
                    song.artist ?? i18n.t("media.unknown_artist")
                }`,
                icon: "user",
                // 点击进歌手页（复用全站「按名字搜歌手」的既有接口）
                show: !!song.artist,
                onClick() {
                    void openArtistPage(song, source?.navigate);
                },
            },
            {
                title: `${i18n.t("media.media_type_album")}: ${
                    song.album ?? i18n.t("media.unknown_album")
                }`,
                icon: "album",
                show: !!song.album,
                // 点击进专辑页；没有 albumId / 平台不支持详情页时给一句提示
                onClick() {
                    if (!source?.navigate) {
                        return;
                    }
                    if (albumTarget) {
                        source.navigate(buildAlbumPath(albumTarget));
                    } else {
                        toast.warn("这首歌暂无专辑详情页");
                    }
                },
            },
            {
                title: "下载封面",
                icon: "array-download-tray",
                show: !!artwork,
                onClick() {
                    void downloadSongArtwork(artwork, song.title ?? "");
                },
            },
            {
                divider: true,
            },
        );
    }
    menuItems.push(
        {
            title: i18n.t("music_list_context_menu.next_play"),
            icon: "motion-play",
            onClick() {
                trackPlayer.addNext(musicItems);
            },
        },
        {
            title: i18n.t("music_list_context_menu.add_to_my_sheets"),
            icon: "document-plus",
            onClick() {
                showModal("AddMusicToSheet", {
                    musicItems: musicItems,
                });
            },
        },
        {
            title: i18n.t("music_list_context_menu.remove_from_sheet"),
            icon: "trash",
            // 订阅语义（订阅歌单 / 聚合订阅）与虚拟歌单的内容不归本地管：上层算的
            // `canRemoveSongs` 为 false，这里就不出现（判定见 `resolveCanRemoveFromSheet`）
            show: canRemoveFromSheet,
            onClick() {
                if (!sheetId) {
                    return;
                }
                void MusicSheet.frontend.removeMusicFromSheet(musicItems, sheetId);
            },
        },
        {
            title: i18n.t("common.remove"),
            icon: "trash",
            show: Boolean(source?.isPlayQueue),
            onClick() {
                trackPlayer.removeMusic(musicItems);
            },
        },
    );

    menuItems.push(
        {
            title: i18n.t("common.download"),
            icon: "array-download-tray",
            show: isArray
                ? !musicItems.every(
                    (item) => isLocalMusic(item) || Downloader.isDownloaded(item),
                )
                : !isLocalMusic(musicItems) && !Downloader.isDownloaded(musicItems),
            onClick() {
                Downloader.startDownload(musicItems);
            },
        },
        {
            title: i18n.t("music_list_context_menu.delete_local_download"),
            icon: "trash",
            show:
                (isArray && musicItems.every((it) => Downloader.isDownloaded(it))) ||
                (!isArray && Downloader.isDownloaded(musicItems)),
            async onClick() {
                const [isSuccess, info] = await Downloader.removeDownloadedMusic(
                    musicItems,
                    true,
                );
                if (isSuccess) {
                    if (isArray) {
                        toast.success(
                            i18n.t(
                                "music_list_context_menu.delete_local_downloaded_songs_success",
                                {
                                    musicNums: musicItems.length,
                                },
                            ),
                        );
                    } else {
                        toast.success(
                            i18n.t(
                                "music_list_context_menu.delete_local_downloaded_song_success",
                                {
                                    songName: (musicItems as IMusic.IMusicItem).title,
                                },
                            ),
                        );
                    }
                } else if (info?.msg) {
                    toast.error(info.msg);
                }
            },
        },
        {
            title: i18n.t(
                "music_list_context_menu.reveal_local_music_in_file_explorer",
            ),
            icon: "folder-open",
            show:
                !isArray &&
                (Downloader.isDownloaded(musicItems) ||
                    musicItems?.platform === localPluginName),
            async onClick() {
                try {
                    if (!isArray) {
                        let realTimeMusicItem = musicItems;
                        if (musicItems.platform !== localPluginName) {
                            realTimeMusicItem = await musicSheetDB.musicStore.get([
                                musicItems.platform,
                                musicItems.id,
                            ]);
                        }

                        const downloadPath = getInternalData<IMusic.IMusicItemInternalData>(
                            realTimeMusicItem,
                            "downloadData",
                        )?.path;

                        const result = await shellUtil.showItemInFolder(downloadPath);
                        if (!result) {
                            throw new Error();
                        }
                    }
                } catch (e) {
                    toast.error(
                        `${i18n.t(
                            "music_list_context_menu.reveal_local_music_in_file_explorer_fail",
                        )} ${e?.message ?? ""}`,
                    );
                }
            },
        },
    );

    showContextMenu({
        x,
        y,
        menuItems,
    });
}

function _MusicList(props: IMusicListProps) {
    const {
        musicList,
        state = RequestStateCode.FINISHED,
        onPageChange,
        musicSheet,
        virtualProps,
        // getAllMusicItems,
        doubleClickBehavior,
        containerStyle,
        hideRows,
        enableDrag,
        onDragEnd,
        selectable = false,
        selectedKeys,
        onSelectionChange,
        canRemoveSongs,
        extraColumns,
        showSourcePlatform,
    } = props;

    /** 是否追加了外部列（追加时列的宽度口径与容器滚动方式都要跟着变） */
    const hasExtraColumns = Boolean(extraColumns?.length);

    /** 多选上下文：把状态注入序号列的复选框 */
    const selectionValue = useMemo(() => {
        if (!selectable || !onSelectionChange) {
            return { selectable: false, selectedKeys: new Set<string>(), toggle: () => void 0 };
        }
        const keys = selectedKeys ?? new Set<string>();
        return {
            selectable: true,
            selectedKeys: keys,
            toggle: (item: IMusic.IMusicItem) => {
                const key = getMusicSelectionKey(item);
                const next = new Set(keys);
                if (next.has(key)) {
                    next.delete(key);
                } else {
                    next.add(key);
                }
                onSelectionChange(next);
            },
        };
    }, [selectable, selectedKeys, onSelectionChange]);

    const [sorting, setSorting] = useState<SortingState>([]);
    /** 右键菜单「作者 / 专辑」点击跳转用（`showMusicContextMenu` 是普通函数，需由这里传入） */
    const navigate = useNavigate();

    /**
     * 表头序号列改成「共 N 首」（产品要求：显示歌曲总数，而不是一个 `#`）。
     *
     * 为什么必须在组件里做：`columnDef` 是模块级常量，拿不到列表长度。
     * 这里只替换**序号列**这一项的 `header`，其余列对象原样复用 ——
     * 依赖数组只放 `musicList.length`，列表内容变化（翻页 / 删除）不会重建列。
     */
    const columns = useMemo<ColumnDef<IMusic.IMusicItem>[]>(() => {
        const count = musicList.length;
        /**
         * 追加列的**合计宽度**决定内置列要不要大幅收紧（见 `EXTRA_COLUMNS_HEAVY_WIDTH`）。
         *
         * 没写 `size` 的外部列按 160 估（与「下载 / 本地」两页的列宽同量级），
         * 宁可多估一点：估小了会让表格超出可用宽度、最后一列被裁。
         */
        const extraTotalWidth = (extraColumns ?? []).reduce(
            (sum, column) => sum + (typeof column.size === "number" ? column.size : 160),
            0,
        );
        const shrinkSizes =
            extraTotalWidth > EXTRA_COLUMNS_HEAVY_WIDTH ? EXTRA_MODE_HEAVY_SIZES : undefined;
        const cloned = columnDef.map((column) => {
            if (column.id === "index") {
                return {
                    ...column,
                    header: () => `共 ${count} 首`,
                } as ColumnDef<IMusic.IMusicItem>;
            }
            /**
             * 标题列要标注来源平台时，覆盖 `cell` 并多传一个 prop。
             *
             * 用「覆盖」而不是 Context：`columnDef` 是模块级常量，组件 props
             * 进不去；但把整棵树包一层 Provider 又会带来几百行纯缩进 diff。
             * 这个覆盖模式本来就存在（上面 `index` 列的 `header` 就是这么改的）。
             */
            if (column.id === "title" && showSourcePlatform) {
                const titleColumn: ColumnDef<IMusic.IMusicItem> = {
                    ...column,
                    cell: (info) => (
                        <TitleCell
                            title={info.getValue() as string}
                            artwork={info.row.original?.artwork}
                            artist={info.row.original?.artist}
                            platform={info.row.original?.platform}
                            showSourcePlatform
                        />
                    ),
                };
                return titleColumn;
            }
            if (!hasExtraColumns) {
                return column;
            }
            const shrunkSize = shrinkSizes?.[column.id ?? ""] ?? 0;
            return shrunkSize > 0
                ? ({ ...column, size: shrunkSize } as ColumnDef<IMusic.IMusicItem>)
                : column;
        });
        // 外部列追加在末尾（顺序由调用方决定：路径 → 大小/格式 → 音质）
        return hasExtraColumns ? cloned.concat(extraColumns) : cloned;
    }, [musicList.length, hasExtraColumns, extraColumns, showSourcePlatform]);

    const musicListRef = useRef(musicList);
    const columnShownRef = useRef(
        AppConfig.getConfig("normal.musicListColumnsShown").reduce(
            (prev, curr) => ({
                ...prev,
                [curr]: false,
            }),
            {},
        ),
    );

    /**
     * 列的显隐状态。
     *
     * 口径与历史完全一致（`musicListColumnsShown` 里列出的内置列 + `hideRows`
     * 指定的内置列 → 隐藏），额外做一件事：**把外部追加列强制设为可见**。
     * `musicListColumnsShown` 的类型只覆盖内置列，但配置是用户可改的 JSON、
     * 历史数据也可能残留未知 key，这里兜一层，避免外部列被同名配置顺手关掉。
     */
    const columnVisibility = useMemo<Record<string, boolean>>(() => {
        const visibility: Record<string, boolean> = hideRows
            ? hideRows.reduce<Record<string, boolean>>(
                (prev, curr) => ({ ...prev, [curr]: false }),
                { ...columnShownRef.current },
            )
            : { ...columnShownRef.current };
        if (extraColumns?.length) {
            extraColumns.forEach((column) => {
                if (column.id) {
                    visibility[column.id] = true;
                }
            });
        }
        return visibility;
    }, [hideRows, extraColumns]);

    /**
     * 「移动歌曲」：把 `fromIndex` 那条移到「第 `beforeN` 首之前」。
     *
     * 纯数学收在 `./drop-target` 的 `moveListItemBefore`（可单测）；这里只负责
     * 把结果交给现有落库链路 `onDragEnd`（`Body` → `applyLikedDisplayOrder` →
     * `updateSheetMusicOrder`）。`onDragEnd` 内部会把「当前可见列表」的新顺序安全
     * 套回完整歌单，因此**过滤态下隐藏项不动、也不丢歌**，与拖拽完全同口径。
     *
     * `moveListItemBefore` 在「等价 no-op」时返回 `null`，这里直接跳过，不白写一次顺序。
     */
    const handleMoveRow = useCallback(
        (fromIndex: number, beforeN: number) => {
            if (!onDragEnd) {
                return;
            }
            const next = moveListItemBefore(musicList, fromIndex, beforeN);
            if (!next) {
                return;
            }
            onDragEnd(next);
        },
        [onDragEnd, musicList],
    );

    const table = useReactTable({
        debugAll: false,
        data: musicList,
        columns: columns,
        state: {
            sorting: sorting,
            columnVisibility: columnVisibility,
        },
        onSortingChange: setSorting,
        getCoreRowModel: getCoreRowModel(),
        getSortedRowModel: getSortedRowModel(),
        /**
         * 用「歌曲身份」而非「数据数组下标」作为行 id。
         *
         * TanStack 默认 `row.id` = 数据下标。整表重排（如合并同步后按平台重排、
         * 拖拽排序）后，同一下标会被另一首歌复用 → React 复用同一个行 DOM 节点，
         * `<img loading="lazy">` 不会重新加载 → 视觉上「封面串图 / 没刷新」。
         * 用 `platform:id` 稳定标识后，React 会按歌曲身份移动/重建行，封面随之正确更新。
         */
        getRowId: (row) => `${row.platform}:${row.id}`,
        // 单元格（如操作列的「删除」/「拖动排序」）需要知道
        // 「这条列表属于哪个歌单」「能不能从它里面删歌」「能不能拖动排序」
        meta: {
            musicSheet,
            canRemoveSongs,
            enableDrag,
            onMoveRow: handleMoveRow,
            musicListLength: musicList.length,
        },
    });

    const tableContainerRef = useRef<HTMLDivElement>();

    /* ================================================================== */
    /* 列宽（可拖拽 + 持久化；纯逻辑在 ./columns.ts）                        */
    /* ================================================================== */

    /**
     * 用户拖过的列宽（列 id → px）。
     *
     * 初值从 AppConfig 读取（`normal.musicListColumnWidths`），**没有的列 = 用默认宽度**。
     * 读取时清洗一遍：配置文件是用户可手改的 JSON，历史脏值不能让表格布局崩掉。
     */
    const [columnWidthOverrides, setColumnWidthOverrides] = useState<MusicListColumnWidthOverrides>(
        () =>
            decodeMusicListColumnWidths(
                AppConfig.getConfig(MUSIC_LIST_COLUMN_WIDTHS_CONFIG_KEY),
            ),
    );

    /**
     * 覆盖表的**实时镜像**。
     *
     * `pointermove` 每帧都要读上一次的值来计算新宽度；用 ref 而不是闭包里的 state，
     * 避免「同一帧里连续两次 move 都基于旧值」导致丢失位移。
     */
    const columnWidthOverridesRef = useRef<MusicListColumnWidthOverrides>(columnWidthOverrides);

    /** 表格容器宽度（px）。0 = 还没量到（首帧）；用于计算吸收列的剩余宽度与拖拽上限 */
    const [containerWidth, setContainerWidth] = useState(0);
    const containerWidthRef = useRef(0);

    /** 正在拖拽的列 id（给手柄画高亮；`null` = 没在拖） */
    const [resizingColumnId, setResizingColumnId] = useState<string | null>(null);

    /** 一次拖拽的上下文（起点 x / 起点宽度）。`null` = 没在拖 */
    const resizeDragRef = useRef<{
        columnId: string;
        startX: number;
        startWidth: number;
    } | null>(null);

    /**
     * 量表格容器宽度。
     *
     * 用 `ResizeObserver` 而不是只在 mount 时 `getBoundingClientRect`：
     * 侧栏折叠 / 窗口缩放都会改容器宽度，吸收列必须跟着重新算，否则右缘又会空出一条。
     * 环境不支持 `ResizeObserver`（极老内核）时退化为 `window.resize`。
     */
    useEffect(() => {
        const element = tableContainerRef.current;
        if (!element) {
            return;
        }
        const measure = () => {
            // `clientWidth` 不含纵向滚动条，且可与表格 `width: 100%` 的内容宽度对齐；
            // 极端情况下（元素隐藏）回落到 getBoundingClientRect。
            const width = Math.round(
                element.clientWidth || element.getBoundingClientRect().width,
            );
            containerWidthRef.current = width;
            setContainerWidth(width);
        };
        measure();
        if (typeof ResizeObserver !== "undefined") {
            const observer = new ResizeObserver(measure);
            observer.observe(element);
            return () => observer.disconnect();
        }
        window.addEventListener("resize", measure);
        return () => window.removeEventListener("resize", measure);
    }, []);

    /** 卸载时把「拖拽中禁止选中」的全局标记清掉（否则页面会一直无法选中文本） */
    useEffect(
        () => () => {
            document.documentElement.removeAttribute("data-ml-col-resizing");
        },
        [],
    );

    /**
     * 落盘（复用既有 AppConfig → `config.json`，不新建存储）。
     *
     * 只在**拖拽结束 / 双击恢复 / 恢复全部**时调用 —— `pointermove` 每帧都写盘会
     * 让 IPC 与磁盘 IO 变成拖拽的瓶颈。
     */
    const persistColumnWidths = useCallback((next: MusicListColumnWidthOverrides) => {
        AppConfig.setConfig({
            [MUSIC_LIST_COLUMN_WIDTHS_CONFIG_KEY]: encodeMusicListColumnWidths(next),
        } as IAppConfig);
    }, []);

    /** 统一更新覆盖表（同时同步 ref、state，可选落盘） */
    const applyColumnWidthOverrides = useCallback(
        (next: MusicListColumnWidthOverrides, persist: boolean) => {
            columnWidthOverridesRef.current = next;
            setColumnWidthOverrides(next);
            if (persist) {
                persistColumnWidths(next);
            }
        },
        [persistColumnWidths],
    );

    /**
     * 开始拖拽某一列的右边界。
     *
     * `preventDefault()` 阻止浏览器的文本选择；`stopPropagation()` 阻止表头的排序点击；
     * `setPointerCapture` 让指针移出 8px 手柄后仍能收到 move / up（否则拖快了会断）。
     */
    const handleResizePointerDown = useCallback(
        (
            event: React.PointerEvent<HTMLDivElement>,
            columnId: string,
            startWidth: number,
        ) => {
            if (event.button !== 0) {
                return;
            }
            /*
             * 这里**故意不** `preventDefault()`：
             * 取消 pointerdown 会连带压掉兼容鼠标事件，双击手势（恢复默认）可能不再派发。
             * 禁止选中文本交给 `data-ml-col-resizing` 的全局 `user-select: none`
             * （在本函数里同步挂上，早于任何 mousemove），拖拽中的 move 事件再 `preventDefault`。
             */
            event.stopPropagation();
            const handle = event.currentTarget;
            try {
                handle.setPointerCapture(event.pointerId);
            } catch {
                // 极老内核不支持指针捕获：退化成普通事件（拖出元素外会断，但不影响功能）
            }
            resizeDragRef.current = {
                columnId,
                startX: event.clientX,
                startWidth,
            };
            setResizingColumnId(columnId);
            // 全局标记：拖拽期间禁止选中文本，光标保持 col-resize（见 index.scss）
            document.documentElement.setAttribute("data-ml-col-resizing", "true");
        },
        [],
    );

    /** 拖拽中：按位移重算宽度并夹到 `[48, 容器 60%]`，只更新内存（不落盘） */
    const handleResizePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        const drag = resizeDragRef.current;
        if (!drag) {
            return;
        }
        event.preventDefault();
        const width = clampMusicListColumnWidth(
            drag.startWidth + (event.clientX - drag.startX),
            containerWidthRef.current,
        );
        if (width === columnWidthOverridesRef.current[drag.columnId]) {
            return;
        }
        const next: MusicListColumnWidthOverrides = {
            ...columnWidthOverridesRef.current,
            [drag.columnId]: width,
        };
        columnWidthOverridesRef.current = next;
        setColumnWidthOverrides(next);
    }, []);

    /** 结束拖拽：清状态 + 落盘（一次）。幂等 —— 手柄与全局兜底都会调它 */
    const finishResize = useCallback(() => {
        if (!resizeDragRef.current) {
            return;
        }
        resizeDragRef.current = null;
        setResizingColumnId(null);
        document.documentElement.removeAttribute("data-ml-col-resizing");
        persistColumnWidths(columnWidthOverridesRef.current);
    }, [persistColumnWidths]);

    /**
     * 全局兜底：指针在窗外 / 手柄外抬起时也要收尾。
     *
     * 正常情况下 `setPointerCapture` 会把 pointerup 送回手柄，但极老内核或捕获失败时
     * 收不到 —— 那样 `data-ml-col-resizing` 会一直挂在 `<html>` 上，整个应用都无法选中文本。
     * 只要在一次拖拽中，就监听 window 的 pointerup / pointercancel。
     */
    useEffect(() => {
        if (!resizingColumnId) {
            return;
        }
        window.addEventListener("pointerup", finishResize);
        window.addEventListener("pointercancel", finishResize);
        return () => {
            window.removeEventListener("pointerup", finishResize);
            window.removeEventListener("pointercancel", finishResize);
        };
    }, [resizingColumnId, finishResize]);

    /** 结束拖拽（手柄上的主入口）：释放捕获后交给 {@link finishResize} */
    const handleResizePointerUp = useCallback(
        (event: React.PointerEvent<HTMLDivElement>) => {
            if (!resizeDragRef.current) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            try {
                event.currentTarget.releasePointerCapture(event.pointerId);
            } catch {
                // 捕获未成功时 release 会抛，忽略即可
            }
            finishResize();
        },
        [finishResize],
    );

    /** 双击手柄：只恢复这一列的默认宽度（不落盘会丢，所以立即落盘） */
    const handleResizeDoubleClick = useCallback(
        (event: React.MouseEvent<HTMLDivElement>, columnId: string) => {
            event.preventDefault();
            event.stopPropagation();
            applyColumnWidthOverrides(
                resetMusicListColumnWidth(columnWidthOverridesRef.current, columnId),
                true,
            );
        },
        [applyColumnWidthOverrides],
    );

    /** 右键表头 →「恢复默认列宽」（全部列） */
    const restoreAllColumnWidths = useCallback(() => {
        applyColumnWidthOverrides(resetAllMusicListColumnWidths(), true);
    }, [applyColumnWidthOverrides]);

    /**
     * 表头右键菜单。
     *
     * 不拦截的话，右键会冒泡到页面的「空白处右键 = 返回上一页」；
     * `showContextMenu` 内部会给全局右键返回打标记，这里再 `stopPropagation` 双保险。
     */
    const handleHeaderContextMenu = useCallback(
        (event: React.MouseEvent<HTMLTableSectionElement>) => {
            event.preventDefault();
            event.stopPropagation();
            showContextMenu({
                x: event.clientX,
                y: event.clientY,
                menuItems: [
                    {
                        title: i18n.t(
                            "music_list_context_menu.reset_column_widths",
                            { defaultValue: "恢复默认列宽" },
                        ),
                        onClick: restoreAllColumnWidths,
                    },
                ],
            });
        },
        [restoreAllColumnWidths],
    );

    const virtualController = useVirtualList({
        data: table.getRowModel().rows,
        getScrollElement: virtualProps?.getScrollElement,
        offsetHeight: () => tableContainerRef.current?.offsetTop ?? 0,
        estimateItemHeight: estimizeItemHeight,
        fallbackRenderCount: !(
            virtualProps?.getScrollElement
        )
            ? -1
            : virtualProps?.fallbackRenderCount ?? 50,
    });

    const [activeItems, setActiveItems] = useState<Set<number>>(new Set());
    const lastActiveIndexRef = useRef(0);

    useEffect(() => {
        setActiveItems(new Set());
        lastActiveIndexRef.current = 0;
        musicListRef.current = musicList;
    }, [musicList]);

    useEffect(() => {
        const ctrlAHandler = (evt: Event) => {
            evt.preventDefault();
            setActiveItems(new Set(Array.from({ length: musicListRef.current.length }, (_, i) => i)));
        };
        hotkeys("Ctrl+A", "music-list", ctrlAHandler);

        return () => {
            hotkeys.unbind("Ctrl+A", ctrlAHandler);
        };
    }, []);

    const _onDrop = useCallback(
        (fromIndex: number, toIndex: number) => {
            if (!onDragEnd) {
                return;
            }
            // 重排数学收在 `./drop-target`（纯函数、有单测）；`null` = 没有移动
            const next = moveListItemTo(musicList, fromIndex, toIndex);
            if (!next) {
                return;
            }
            onDragEnd(next);
        },
        [onDragEnd, musicList],
    );

    /** 拖拽数据的 tag（`DragReceiver.startDrag` 写入 `dataTransfer`，跨组件约定值） */
    /**
     * 拖拽插入位置的**行级**指示（`{ rowIndex, edge }`，同一时刻最多一行）。
     *
     * ## 为什么换成行级（这是 P0 的修法）
     *
     * 旧实现把两个 `DragReceiver` 当**兄弟单元格**塞进 `<tr>`（`insideTable` 会渲染成
     * `<td>`），于是数据行 8 个 td、表头 6 个 th —— 多出来的 2 个隐式列和歌名列平分
     * 剩余宽度，表格只铺到容器的 ~68%（1440 档空白 452.67px）。
     *
     * 现在放置区就是 `<tr>` 本身（处理器见 `./row-drag`）：`dragover` 时按指针落在行的
     * 上半 / 下半决定插入点（`top` → 本行之前，`bottom` → 本行之后），视觉指示交给
     * `tr[data-drop-edge]` 的 CSS（给每个 `<td>` 画 2px 渐变线，**不新增任何单元格**）。
     *
     * `ref` 与 `state` 成对：`dragover` 每秒会触发几十次，只在「换行 / 换边」时才 `setState`，
     * 否则每帧重建整张虚拟列表。
     */
    const [dropEdge, setDropEdge] = useState<{ rowIndex: number; edge: MusicListDropEdge } | null>(
        null,
    );
    const dropEdgeRef = useRef<{ rowIndex: number; edge: MusicListDropEdge } | null>(null);

    /** 清掉落点指示（幂等；没有就什么都不做） */
    const clearDropEdge = useCallback(() => {
        if (!dropEdgeRef.current) {
            return;
        }
        dropEdgeRef.current = null;
        setDropEdge(null);
    }, []);

    /**
     * 更新落点指示（同「行 + 边」不重复 setState）。
     *
     * @param rowIndex 指针所在行的下标
     * @param edge 上边缘 / 下边缘
     */
    const updateDropEdge = useCallback(
        (rowIndex: number, edge: MusicListDropEdge) => {
            const previous = dropEdgeRef.current;
            if (previous && previous.rowIndex === rowIndex && previous.edge === edge) {
                return;
            }
            const next = { rowIndex, edge };
            dropEdgeRef.current = next;
            setDropEdge(next);
        },
        [],
    );

    /**
     * 四个拖拽处理器（**唯一实现**在 `./row-drag`）。
     *
     * 为什么不再内联写在这里：上一版把 `dataTransfer.types.includes("itemTag")` 直接写进
     * dragover，而规范会把 `setData` 的 format 转小写（实测 `["itemindex","itemtag"]`），
     * 判定恒 false → 行级 dragover 永远早退 → 指示线永不出现（QA 复审 D1）。
     * 口径收进 `row-drag` 之后，大小写归一化只在一处，四条 handler 共用同一判据。
     */
    const rowDragHandlers = useMemo(
        () =>
            createRowDragHandlers({
                isIndicatorOnRow: (rowIndex) => dropEdgeRef.current?.rowIndex === rowIndex,
                setIndicator: updateDropEdge,
                clearIndicator: clearDropEdge,
                moveItem: _onDrop,
            }),
        [updateDropEdge, clearDropEdge, _onDrop],
    );

    const handleRowDragOver = enableDrag ? rowDragHandlers.onDragOver : undefined;
    const handleRowDragLeave = enableDrag ? rowDragHandlers.onDragLeave : undefined;
    const handleRowDrop = enableDrag ? rowDragHandlers.onDrop : undefined;
    const handleRowDragEnd = enableDrag ? rowDragHandlers.onDragEnd : undefined;

    /**
     * 可见列 + 解析后的列宽。
     *
     * `<col>` 宽度、拖拽手柄的起点宽度、是否横向滚动全部来自这一份结果 ——
     * 三者用同一个源，避免「看的是 240、拖起来从 84 开始」这类错位。
     */
    const visibleHeaders = table.getHeaderGroups()[0]?.headers ?? [];
    const resolvedColumns = resolveResizableMusicListColWidths(
        visibleHeaders.map((header) => ({
            id: header.id,
            size: header.column.columnDef.size,
        })),
        columnWidthOverrides,
        containerWidth,
    );

    return (
        <SelectionContext.Provider value={selectionValue}>
            <div
                className={
                    hasExtraColumns
                        ? "music-list-container music-list-container--with-extra-columns"
                        : "music-list-container"
                }
                style={containerStyle}
                ref={tableContainerRef}
                data-columns-overflow={resolvedColumns.overflow || undefined}
                tabIndex={-1}
                onFocus={() => {
                    hotkeys.setScope("music-list");
                }}
                onBlur={() => {
                    hotkeys.setScope("all");
                }}
            >
                <table
                    style={{
                        height: virtualController.totalHeight + estimizeItemHeight,
                        tableLayout: "fixed",
                        /**
                         * 表格宽度**显式**钉成 `100%`，并补一条 `minWidth: 100%`。
                         *
                         * `width: 100%` 让表格的右边缘永远和容器（也就是页面右内边距）
                         * 对齐 —— 这是「列表没有贴着右边缘」那条反馈的根：
                         * 之前只有「追加了外部列」时才写这个 `100%`，默认模式靠全局
                         * `document/styles/tables.scss` 的 `table { width: 100% }` 兜着；
                         * 一旦那份全局样式没加载 / 被覆盖，表格就会缩成「列宽之和」，
                         * 右侧空出一条（表头分隔线止于 890px、行底却到 1190px 就是这个形态）。
                         *
                         * `minWidth: 100%` 是第二道保险：列宽之和可能**大于**容器（重列模式 / 用户把列拖宽），
                         * 此时表格宽度 = 列宽之和，由 `.music-list-container` 的
                         * `overflow-x: auto` 横向滚动兜住；而它永远不会被压得比容器更窄。
                         */
                        width: "100%",
                        minWidth: "100%",
                    }}
                >
                    {/*
                     * 列宽的唯一来源：`colgroup` + `<col>`。
                     *
                     * 之前把 width 写在 th/td 上，配合 `table-layout: fixed` 时，
                     * 各浏览器/各容器下的最终宽度会出现「同一组件两个页面不一样」的情况
                     * （远程歌单页表格没铺满、最近播放页正常）。`col` 是表格列宽的权威来源，
                     * 且只影响列、不参与单元格 box 计算，行为最可预测。
                     *
                     * 宽度由 `./columns.ts` 的 `resolveResizableMusicListColWidths` 裁决：
                     * - 总宽 < 容器：吸收列写 `calc(100% - 其余列 px 之和)` → 右侧空白 0；
                     * - 总宽 ≥ 容器：全部写 px → 容器横向滚动，任何列都不被压窄；
                     * - 用户拖过的列用它保存的 px，其余列用默认 px。
                     */}
                    <colgroup>
                        {visibleHeaders.map((header, index) => (
                            <col
                                key={header.id}
                                style={{ width: resolvedColumns.widths[index] }}
                            />
                        ))}
                    </colgroup>
                    {/*
                     * 表头右键 = 「恢复默认列宽」（全部列）。
                     *
                     * 每列右边界另有拖拽手柄（双击恢复该列），见下面的 `music-list-column-resizer`。
                     */}
                    <thead onContextMenu={handleHeaderContextMenu}>
                        <tr>
                            {visibleHeaders.map((header, index) => {
                                /**
                                 * 拖拽起点用**实际渲染宽度**：
                                 * 吸收列的真实宽度是「容器 - 其它列」，与 `columnDef.size` 不等。
                                 */
                                const startWidth = resolvedColumns.renderedPx[index];
                                const isResizing = resizingColumnId === header.id;
                                return (
                                    <th
                                        key={header.id}
                                        data-id={header.id}
                                        data-resizing={isResizing || undefined}
                                        onClick={header.column.getToggleSortingHandler()}
                                    >
                                        {flexRender(
                                            header.column.columnDef.header,
                                            header.getContext(),
                                        )}
                                        <div
                                            className="sort-container"
                                            data-sorting={header.column.getIsSorted() !== false}
                                        >
                                            <SwitchCase.Switch switch={header.column.getIsSorted()}>
                                                <SwitchCase.Case case={"asc"}>
                                                    <SvgAsset iconName="sort-asc"></SvgAsset>
                                                </SwitchCase.Case>
                                                <SwitchCase.Case case={"desc"}>
                                                    <SvgAsset iconName="sort-desc"></SvgAsset>
                                                </SwitchCase.Case>
                                                <SwitchCase.Case case={false}>
                                                    <SvgAsset iconName="sort"></SvgAsset>
                                                </SwitchCase.Case>
                                            </SwitchCase.Switch>
                                        </div>
                                        {/*
                                         * 列宽拖拽手柄（pointer 事件）。
                                         *
                                         * - `cursor: col-resize` + 8px 热区（见 index.scss）；
                                         * - `stopPropagation`：拖拽 / 点击手柄都不会触发列排序；
                                         * - 双击 = 恢复这一列的默认宽度；
                                         * - 手柄是 `<th>` 里的 `div`，**不是单元格**，td/th/col 仍为 6/6/6。
                                         */}
                                        <div
                                            className="music-list-column-resizer"
                                            data-resizing={isResizing || undefined}
                                            role="separator"
                                            aria-orientation="vertical"
                                            title={i18n.t(
                                                "music_list_context_menu.resize_column_tooltip",
                                                {
                                                    defaultValue:
                                                        "拖动调整列宽，双击恢复默认宽度",
                                                },
                                            )}
                                            onPointerDown={(event) =>
                                                handleResizePointerDown(
                                                    event,
                                                    header.id,
                                                    startWidth,
                                                )
                                            }
                                            onPointerMove={handleResizePointerMove}
                                            onPointerUp={handleResizePointerUp}
                                            onPointerCancel={handleResizePointerUp}
                                            onDoubleClick={(event) =>
                                                handleResizeDoubleClick(event, header.id)
                                            }
                                            onClick={(event) => {
                                                // 不冒泡到 `<th onClick>`，避免点手柄时触发排序
                                                event.stopPropagation();
                                            }}
                                        />
                                    </th>
                                );
                            })}
                        </tr>
                    </thead>
                    <tbody
                        style={{
                            transform: `translateY(${virtualController.startTop}px)`,
                        }}
                    >
                        {virtualController.virtualItems.map((virtualItem) => {
                            const row = virtualItem.dataItem;

                            if (!row.original) {
                                return null;
                            }
                            return (
                                <MusicListRow
                                    key={row.id}
                                    rowKey={row.id}
                                    rowIndex={virtualItem.rowIndex}
                                    active={activeItems.has(virtualItem.rowIndex)}
                                    dropEdge={
                                        dropEdge?.rowIndex === virtualItem.rowIndex
                                            ? dropEdge.edge
                                            : undefined
                                    }
                                    enableDrag={enableDrag}
                                    onRowContextMenu={(e) => {
                                        if (
                                            activeItems.size > 1
                                        ) {
                                            const selectedItems: IMusic.IMusicItem[] = [];
                                            const rows = table.getRowModel().rows;
                                            activeItems.forEach(item => {
                                                selectedItems.push(rows[item].original);
                                            });

                                            showMusicContextMenu(
                                                selectedItems,
                                                e.clientX,
                                                e.clientY,
                                                { musicSheet, canRemoveSongs, navigate },
                                            );
                                        } else {
                                            lastActiveIndexRef.current = virtualItem.rowIndex;
                                            setActiveItems(new Set([virtualItem.rowIndex]));
                                            showMusicContextMenu(
                                                row.original,
                                                e.clientX,
                                                e.clientY,
                                                { musicSheet, canRemoveSongs, navigate },
                                            );
                                        }
                                    }}
                                    onRowClick={() => {
                                        // 如果点击的时候按下shift
                                        if (hotkeys.shift) {
                                            let start = lastActiveIndexRef.current;
                                            let end = virtualItem.rowIndex;

                                            if (start >= end) {
                                                [start, end] = [end, start];
                                            }

                                            if (end > musicListRef.current.length) {
                                                end = musicListRef.current.length - 1;
                                            }

                                            setActiveItems(
                                                new Set(
                                                    Array.from({ length: end - start + 1 }, (_, i) => start + i),
                                                ),
                                            );
                                        } else if (hotkeys.ctrl) {
                                            const newSet = new Set(activeItems);
                                            if (newSet.has(virtualItem.rowIndex)) {
                                                newSet.delete(virtualItem.rowIndex);
                                            } else {
                                                newSet.add(virtualItem.rowIndex);
                                            }
                                            setActiveItems(newSet);
                                        } else {
                                            setActiveItems(new Set([virtualItem.rowIndex]));
                                            lastActiveIndexRef.current = virtualItem.rowIndex;
                                        }
                                    }}
                                    onRowDoubleClick={() => {
                                        // 从歌单页双击播放：标记来源歌单，回响的「常听歌单」靠它统计
                                        markSheetPlayContext(musicSheet);
                                        /**
                                         * 双击之前必然先触发两次单击，因此这一行已经被
                                         * `onClick` 置成「选中」（`tr[data-active="true"]`，
                                         * 底色 `--listActiveColor` = 0.18 alpha）。播放是**一次性
                                         * 动作**，不该留下一条深灰的「选中」条 —— 用户会把它读成
                                         * 「这行被选中了 / 卡在 hover 态」。
                                         *
                                         * 所以播放后立刻清掉行选中。**单选 / Ctrl / Shift 多选不受影响**：
                                         * 那条路径走的是 `onClick`，与这里无关（右键菜单的多选依赖它）。
                                         */
                                        setActiveItems(new Set());
                                        const config =
                                    doubleClickBehavior ??
                                    AppConfig.getConfig("playMusic.clickMusicList");
                                        if (config === "replace") {
                                            trackPlayer.playMusicWithReplaceQueue(
                                                table.getRowModel().rows.map((it) => it.original),
                                                row.original,
                                                { source: "double_click" },
                                            );
                                        } else {
                                            trackPlayer.playMusic(row.original, { source: "double_click" });
                                        }
                                    }}
                                    onRowDragStart={(e) => {
                                        // 行级拖拽源：把行下标与 tag 写进 dataTransfer，
                                        // 放置区（同样行级）据此判断「是不是本列表的拖拽」
                                        startDrag(e, virtualItem.rowIndex, MUSIC_LIST_DRAG_TAG);
                                    }}
                                    onRowDragOver={handleRowDragOver}
                                    onRowDragLeave={handleRowDragLeave}
                                    onRowDrop={handleRowDrop}
                                    onRowDragEnd={handleRowDragEnd}
                                    cells={row.getVisibleCells().map((cell) => (
                                        <td key={cell.id}>
                                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                                        </td>
                                    ))}
                                />
                            );
                        })}
                    </tbody>
                    <tfoot
                        style={{
                            height:
                            virtualController.totalHeight -
                            virtualController.virtualItems.length * estimizeItemHeight,
                        }}
                    ></tfoot>
                </table>
                <Condition
                    condition={musicList.length === 0}
                    falsy={
                        <BottomLoadingState
                            state={state}
                            onLoadMore={onPageChange}
                        ></BottomLoadingState>
                    }
                >
                    <Empty></Empty>
                </Condition>
            </div>
        </SelectionContext.Provider>
    );
}

export default memo(
    _MusicList,
    (prev, curr) =>
        prev.state === curr.state &&
        prev.enableDrag === curr.enableDrag &&
        prev.musicList === curr.musicList &&
        prev.onPageChange === curr.onPageChange &&
        prev.onDragEnd === curr.onDragEnd &&
        prev.canRemoveSongs === curr.canRemoveSongs &&
        // 追加列要参与比较：调用方用 useMemo 保证身份稳定，不会因此反复重渲染
        prev.extraColumns === curr.extraColumns &&
        /**
         * 多选三件套必须参与比较。
         *
         * `_MusicList` 是 `memo` 的：比较器返回 `true` 就整棵子树不重渲染，
         * 而复选框的勾选态是通过 `SelectionContext.Provider` 的 value 传进
         * 序号列的 —— 不比较这三个 prop 的话，父组件把 `selectable` 改成
         * `true`、或把 `selectedKeys` 换成新 Set，`_MusicList` 都不会重渲染：
         * **复选框不出现、「全选」不点亮**（`4afa1e7` 加多选 prop 时漏了这里）。
         *
         * 三个 prop 的身份特性（不会引入多余重渲染）：
         * - `selectable` 是布尔；
         * - `selectedKeys` 由调用方 `useState` 持有，只在真正勾选时换新 Set；
         * - `onSelectionChange` 通常是 `setState` 本身，身份恒定。
         */
        prev.selectable === curr.selectable &&
        prev.selectedKeys === curr.selectedKeys &&
        prev.onSelectionChange === curr.onSelectionChange &&
        /**
         * 来源平台角标：它决定标题列的 `cell` 被不被覆盖，
         * 不参与比较的话父组件把它由 false 改成 true 时整棵子树不重渲染，
         * 角标永远不出现（和上面多选三件套是同一类坑）。
         */
        prev.showSourcePlatform === curr.showSourcePlatform &&
        prev.musicSheet &&
        curr.musicSheet &&
        isSameMedia(prev.musicSheet, curr.musicSheet),
);
