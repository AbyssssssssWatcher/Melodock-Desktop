import MusicList, { getMusicSelectionKey } from "@/renderer/components/MusicList";
import type { ColumnDef } from "@tanstack/react-table";
import "./index.scss";
import SvgAsset from "@/renderer/components/SvgAsset";
import {
    ReactNode,
    useEffect,
    useMemo,
    useState,
    useSyncExternalStore,
    useTransition,
} from "react";
import Condition from "@/renderer/components/Condition";
import Loading from "@/renderer/components/Loading";
import trackPlayer from "@renderer/core/track-player";
import { showModal } from "@/renderer/components/Modal";
import { RepeatMode, RequestStateCode } from "@/common/constant";
import { offsetHeightStore } from "../../store";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import { markDuplicateEntries } from "@renderer/core/like-sync/plan-liked-merge";
import { applyLikedDisplayOrder } from "@renderer/core/like-sync/order-liked";
import {
    getLikedSourceRecordsVersion,
    subscribeLikedSourceRecords,
} from "@renderer/core/like-sync/liked-source-record";
import {
    createLikedPlatformColumn,
    shouldAttachLikedPlatformColumn,
} from "./platform-column";
import LikedDuplicatesDialog from "../LikedDuplicates";
import AppConfig from "@shared/app-config/renderer";
import Downloader from "@/renderer/core/downloader";
import { useTranslation } from "react-i18next";

interface IProps {
    musicSheet: IMusic.IMusicSheetItem;
    musicList: IMusic.IMusicItem[];
    state?: RequestStateCode;
    onLoadMore?: () => void;
    options?: ReactNode;
    /**
     * 是否允许从本歌单删除歌曲（行内删除按钮 + 右键菜单）。
     *
     * 由 `MusicSheetlikeView` 按「是否真实存在 + 是否订阅语义（`type` 与
     * `aggregateMode` 共同决定）」算好后传下来；
     * `undefined` 时 `MusicList` 走它自己的历史推断（不传就保持旧行为）。
     */
    canRemoveSongs?: boolean;
    /** 多选模式 */
    selectable?: boolean;
    /** 已选中的歌曲 key */
    selectedKeys?: Set<string>;
    /** 选中变化 */
    onSelectionChange?: (keys: Set<string>) => void;
    /**
     * 多选状态（由 MusicSheetlikeView 注入）。
     *
     * 按钮组已经挪到封面右侧 / 顶部批量条，Body 这里只负责
     * 「全选 + 已选中 N 首」这一行的状态。
     */
    selection?: {
        selecting: boolean;
        count: number;
        total: number;
        allSelected: boolean;
        exit: () => void;
        toggleAll: () => void;
    };
    /**
     * 调用方追加的额外列（feed 三页的「平台」列）。
     *
     * 「我喜欢」自己的平台列优先级更高：两者同时存在时以「我喜欢」为准。
     */
    extraColumns?: ColumnDef<IMusic.IMusicItem, any>[];
}
export default function Body(props: IProps) {
    const {
        musicList = [],
        musicSheet,
        state,
        onLoadMore,
        options,
        canRemoveSongs,
        selectable,
        selectedKeys,
        onSelectionChange,
        selection,
        extraColumns: extraColumnsProp,
    } = props;

    const [inputSearch, setInputSearch] = useState("");
    const [filterMusicList, setFilterMusicList] = useState<
    IMusic.IMusicItem[] | null
    >(null);
    const [isPending, startTransition] = useTransition();
    const { t } = useTranslation();

    useEffect(() => {
        if (inputSearch.trim() === "") {
            setFilterMusicList(null);
        } else {
            startTransition(() => {
                const caseSensitive = AppConfig.getConfig(
                    "playMusic.caseSensitiveInSearch",
                );
                if (caseSensitive) {
                    setFilterMusicList(
                        musicList.filter(
                            (item) =>
                                item.title?.includes(inputSearch) ||
                item.artist?.includes(inputSearch) ||
                item.album?.includes(inputSearch),
                        ),
                    );
                } else {
                    const searchText = inputSearch.toLocaleLowerCase();
                    setFilterMusicList(
                        musicList.filter(
                            (item) =>
                                item.title?.toLocaleLowerCase()?.includes(searchText) ||
                item.artist?.toLocaleLowerCase()?.includes(searchText) ||
                item.album?.toLocaleLowerCase()?.includes(searchText),
                        ),
                    );
                }
            });
        }
    }, [inputSearch]);

    useEffect(() => {
        setInputSearch("");
    }, [musicSheet?.id]);

    /**
     * 当前歌单是不是「我喜欢」。
     *
     * 「平台」列**只在这里**挂载：平台歌单 / 专辑 / 榜单 / feed 的内容不归用户所有，
     * 给它们标「这条喜欢同步到哪家」既无意义也会误导。
     * 判定本身是纯函数（`shouldAttachLikedPlatformColumn`），可单测。
     */
    const isFavoriteSheet = shouldAttachLikedPlatformColumn(musicSheet?.id);

    /**
     * 「平台」列的**同步记录版本号**。
     *
     * 点♥️后同步是**异步**的（写库成功才发请求），记录落地时列表通常已经渲染完了。
     * 订阅记录表变更 → 同步一结束整列重算，图标从「自身平台」纠正成「实际落地平台」
     * （或 `md`）。`getServerSnapshot` 与客户端同值：本组件只在渲染层跑。
     */
    const sourceRecordVersion = useSyncExternalStore(
        subscribeLikedSourceRecords,
        getLikedSourceRecordsVersion,
        getLikedSourceRecordsVersion,
    );

    /**
     * 被判为重复的条目（同名同歌手的第 2 条起）。
     *
     * 口径见 `@renderer/core/like-sync/plan-liked-merge`：**只标记、不删除**，
     * 判定复用 `normalize.getNormKey`（跨平台同一首歌也能识别）。
     *
     * ⚠️ 改造后重复**不再占一列**（「重复」列已换成「平台」列）：这里的输出只喂给
     * 工具行的提示条 + 「清理重复项」按钮（`requestCleanupDuplicates`）。
     * 清理必须由用户二次确认，默认一条都不删。
     */
    const markedDuplicates = useMemo(
        () => (isFavoriteSheet ? markDuplicateEntries(musicList) : []),
        [isFavoriteSheet, musicList],
    );

    /**
     * 额外的「平台」列（**只在「我喜欢」挂载**）。
     *
     * 与改造前的差异：
     * - 「重复」列已删除，换成「平台」列（用户反馈「重复」语义不好）；
     * - **不再只在有重复时才出现** —— 每一行都要能看出「同步到哪家 / 只在本地」，
     *   所以「我喜欢」只要有歌就挂这一列；
     * - 其它歌单页（平台歌单 / 专辑 / 榜单 / feed）默认返回 `undefined`，列模型与改造前
     *   **完全一致**（不增加列、不触发横向滚动）；feed 三页要平台列时由调用方通过
     *   `extraColumns` 传进来。
     *
     * `MusicList` 的列模型以数组身份为依赖，所以必须 `useMemo`；
     * `sourceRecordVersion` 进依赖是**故意的**：同步结果落地后要让整列重算，
     * 否则图标会停在同步前的猜测值上（`t` 变化同理：切语言后表头 / tooltip 要重算）。
     * 它在回调里没有直接读，`react-hooks/exhaustive-deps` 会提示「多余依赖」——**忽略它**。
     */
    const extraColumns = useMemo(() => {
        if (!isFavoriteSheet) {
            return extraColumnsProp;
        }
        return [
            createLikedPlatformColumn({
                headerLabel: t("media.media_platform"),
                labelOf: (platform) =>
                    t(`like_sync.platform.${platform}`, { defaultValue: platform }),
            }),
        ];
    }, [isFavoriteSheet, t, sourceRecordVersion, extraColumnsProp]);

    /**
     * 「清理重复项」：**必须由用户显式触发**，默认不删任何东西。
     *
     * ## 为什么改成弹窗（而不是「一句话确认 + 一键全删」）
     *
     * 一键全删有两个死穴：
     * 1. 用户看不到删的是谁（同名同歌手的可能只是两道不同版本）；
     * 2. 跨平台重复时，人们真正想删的往往是**另一家那一条**，而不是列表里靠后的那条 ——
     *    而 `markDuplicateEntries` 的输出恰恰只包含「第 2 条起」。
     *
     * 现在打开 {@link LikedDuplicatesDialog}：按「同一首歌」分组，一行 = 一个平台的那条，
     * 行尾两个按钮分别是「只删本地（垃圾桶）」与「取消喜欢 + 平台同步（♥️）」，
     * 各自还有行内二次确认。删除语义的分流在
     * `@renderer/core/like-sync/duplicate-actions` 里（有单测锁定「垃圾桶不碰平台」）。
     *
     * ⚠️ 弹窗内部用的是 `useMusicSheet`（订阅删歌 API 会触发的那个回调），
     * 所以删完一条之后**这个计数**与弹窗列表会自动一起重算 ——
     * 不要把 `markedDuplicates` 缓存进 `useState`，那样就不同步了。
     */
    const requestCleanupDuplicates = () => {
        showModal("Base", {
            defaultClose: true,
            withBlur: false,
            children: <LikedDuplicatesDialog sheetId={defaultSheet.id} />,
        });
    };

    return (
        <div className="music-sheetlike-view--body-container">
            {/**
             * 列表工具行：
             * - 普通模式：右侧一个搜索框（按钮组已经在封面右侧了）
             * - 批量模式：左侧全选 + 已选中计数
             */}
            <div className="list-toolbar" data-selecting={selection?.selecting ? "true" : "false"}>
                {selection?.selecting ? (
                    <div className="sheet-selection-row">
                        <label className="sheet-selection-row--all">
                            <input
                                type="checkbox"
                                checked={selection.allSelected}
                                onChange={() => selection.toggleAll()}
                            />
                            <span>全选</span>
                        </label>
                        <span className="sheet-selection-row--count">
                            已选中 {selection.count} 首
                        </span>
                    </div>
                ) : (
                    <>
                        {/**
                         * 重复提示条：**「我喜欢」里常驻**（文案与位置都没有变）。
                         *
                         * ## 为什么不再「有重复才出现」
                         *
                         * 用户要求「没有重复时按钮仍然可见」：这个入口是他自己找过去的，
                         * 一进来发现按钮消失了，会以为功能被删了。现在计数如实显示为 0，
                         * 点开弹窗看到的是「没有发现重复项」空态 —— 行为可预期，也更好解释。
                         *
                         * 提示条本身**不删任何东西**：清理一律走弹窗 + 行内二次确认
                         * （`requestCleanupDuplicates` → `LikedDuplicatesDialog`）。
                         */}
                        {isFavoriteSheet ? (
                            <div className="sheet-duplicate-chip">
                                <span
                                    className="sheet-duplicate-chip--text"
                                    title={t("like_sync.duplicate_badge_tooltip")}
                                >
                                    {t("like_sync.duplicate_chip", {
                                        count: markedDuplicates.length,
                                    })}
                                </span>
                                <button
                                    type="button"
                                    className="sheet-duplicate-chip--action"
                                    onClick={requestCleanupDuplicates}
                                >
                                    {t("like_sync.duplicate_cleanup")}
                                </button>
                            </div>
                        ) : null}
                        {/**
                         * 拖拽提示：只在**可拖动排序**的歌单出现（`enableDrag` 与
                         * `canRemoveSongs` 同口径，见下方 `MusicList`）。
                         *
                         * 为什么要写在界面上：拖拽手柄只是一个三条横线的小图标，
                         * 用户不知道「拖动后的顺序会保存」，也不会猜到搜索过滤时
                         * 拖拽只影响可见的那几条。文案本身不做任何操作。
                         */}
                        {canRemoveSongs ? (
                            <span
                                className="sheet-drag-hint"
                                title={t("like_sync.drag_hint_tooltip")}
                            >
                                {t("like_sync.drag_hint")}
                            </span>
                        ) : null}
                        <div className="search-in-music-list-container">
                            <input
                                spellCheck={false}
                                onChange={(evt) => {
                                    setInputSearch(evt.target.value);
                                }}
                                value={inputSearch}
                                className="search-in-music-list"
                                placeholder="搜索"
                            ></input>
                            <SvgAsset iconName="magnifying-glass"></SvgAsset>
                        </div>
                    </>
                )}
            </div>

            <Condition
                condition={
                    (!isPending || filterMusicList === null) &&
          state !== RequestStateCode.PENDING_FIRST_PAGE
                }
                falsy={<Loading></Loading>}
            >
                <MusicList
                    musicList={filterMusicList ?? musicList}
                    // getAllMusicItems={() => musicList} // TODO: 过滤歌曲
                    musicSheet={musicSheet}
                    state={state}
                    onPageChange={onLoadMore}
                    canRemoveSongs={canRemoveSongs}
                    virtualProps={{
                        getScrollElement() {
                            return document.querySelector("#page-container");
                        },
                        offsetHeight: () => offsetHeightStore.getValue(),
                    }}
                    selectable={selectable}
                    selectedKeys={selectedKeys}
                    onSelectionChange={onSelectionChange}
                    /** 「平台」列：「我喜欢」自带；其它页面（feed 三页）由调用方传入 */
                    extraColumns={extraColumns}
                    /**
                     * 可拖动排序 = 「收藏语义」的歌单（我喜欢 / 我的收藏 / 本地歌单）。
                     *
                     * 和删歌用同一口径：订阅歌单的内容以远端为准，允许拖动只会在
                     * 下次同步时被覆盖，所以直接不给排序能力。
                     */
                    enableDrag={Boolean(canRemoveSongs)}
                    onDragEnd={(newData) => {
                        if (!musicSheet?.id) {
                            return;
                        }
                        /**
                         * 拖拽**只改顺序**（用户完全自由排序，落库后重启仍然保持）。
                         *
                         * ## 为什么不能直接把 `newData` 落库
                         *
                         * 传给 `MusicList` 的是 `filterMusicList ?? musicList` —— 列表处于
                         * 搜索过滤状态时，`newData` 只是**可见的那几条**的重排结果，而
                         * `updateSheetMusicOrder` 是整体覆盖落库：直接把 `newData` 写下去，
                         * 未显示的歌就从这个歌单里消失了（「拖一下就丢歌」）。
                         *
                         * `applyLikedDisplayOrder` 把「可见子集的新顺序」套回**完整**列表：
                         * 可见项换位置、隐藏项原地不动，输出长度与元素引用都与入参一致 ——
                         * 不丢条目、不造新 id、不改条目内容与重复标记。
                         *
                         * 持久化复用仓库既有的歌单顺序字段（`musicSheets` 的 `musicList`
                         * 顺序，见 `MusicSheet.frontend.updateSheetMusicOrder`），不新建存储；
                         * 老数据没有这个字段时读出来就是空列表，按时间轴顺序展示，不会报错。
                         */
                        const ordered = applyLikedDisplayOrder(
                            musicList,
                            newData.map((item) => getMusicSelectionKey(item)),
                        );
                        if (ordered.length !== musicList.length) {
                            // 理论上不可能（纯函数保证同长度）。宁可不落库，也不丢歌。
                            return;
                        }
                        void MusicSheet.frontend.updateSheetMusicOrder(musicSheet.id, ordered);
                    }}
                ></MusicList>
            </Condition>
        </div>
    );
}
