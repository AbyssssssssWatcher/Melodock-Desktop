import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "react-toastify";
import { useTranslation } from "react-i18next";
import { RequestStateCode, RepeatMode } from "@/common/constant";
import Body from "./components/Body";
import Header from "./components/Header";
import SheetActions from "./components/Actions";
import LikedMergeAction from "./components/LikedMerge";
import BatchUnlikeConfirm from "./components/BatchUnlikeConfirm";
import { initValue, offsetHeightStore } from "./store";
import SvgAsset from "@/renderer/components/SvgAsset";
import { hideModal, showModal } from "@/renderer/components/Modal";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import { maybeTriggerAutoMergeOnFavoriteEnter } from "@/renderer/core/like-sync/auto-merge-trigger";
import trackPlayer from "@renderer/core/track-player";
import Downloader from "@/renderer/core/downloader";
import { getMusicSelectionKey } from "@/renderer/components/MusicList";
import { isSheetInStore, resolveRemoveMusicTarget, resolveSheetCapabilities } from "./sheet-exists";
import { runBatchUnlike, BATCH_UNLIKE_PLATFORM_LIMIT, type BatchUnlikeChoice } from "./batch-unlike";
import "./index.scss";

interface IMusicSheetlikeViewProps {
    scrollElement?: HTMLElement;
    musicSheet: IMusic.IMusicSheetItem;
    musicList?: IMusic.IMusicItem[];
    state?: RequestStateCode;
    onLoadMore?: () => void;
    options?: ReactNode;
    /** 是否展示来源tag */
    hidePlatform?: boolean;
    /**
     * 显式覆盖「能不能编辑元信息（改名 / 简介 / 聚合订阅源）」。
     *
     * 不传时按「该 id 是否在 `musicSheetsStore` 里」推断：虚拟歌单（平台歌单 / 专辑 /
     * 榜单 / 最近播放 / feed）编辑会产幽灵数据，故不允许。
     * feed 页显式传 `false` 作为双保险。
     */
    canEditMeta?: boolean;
    /**
     * 显式覆盖「能不能换封面」。
     *
     * 与 `canEditMeta` 分开是因为二者虽然当前判定相同，语义不同：
     * 换封面写的是 `customCover`，订阅 / 聚合歌单换封面是有意义的。
     * 不传时同样按「是否在库里」推断。
     */
    canChangeCover?: boolean;
    /**
     * 追加到列表末尾的额外列（`MusicList` 的 `extraColumns` 扩展点）。
     *
     * 「我喜欢」的「平台」列由 `Body` 自己按歌单 id 挂载；这里只给**其它页面**用
     * （feed 三页的平台列）。`Body` 里「我喜欢」优先，冲突时忽略本 prop。
     */
    extraColumns?: ColumnDef<IMusic.IMusicItem, any>[];
}

export default function MusicSheetlikeView(props: IMusicSheetlikeViewProps) {
    const {
        musicSheet,
        musicList,
        state = RequestStateCode.IDLE,
        onLoadMore,
        options,
        hidePlatform,
        canEditMeta: canEditMetaProp,
        canChangeCover: canChangeCoverProp,
        extraColumns,
    } = props;

    /** 是否处于多选模式 */
    const [selecting, setSelecting] = useState(false);
    /** 已选中的歌曲 key */
    const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
    const { t } = useTranslation();

    const list = useMemo(() => musicList ?? [], [musicList]);

    /**
     * 进入「我喜欢」页时，静默触发一次「平台 → MD」自动拉取（问题 4）。
     *
     * ## 为什么放在这里
     *
     * 「平台『我喜欢』→ 本地」过去只有手动入口（`平台♥️歌曲管理` 弹窗的「同步」按钮），
     * 用户在网易云 App 新收藏后，MD 不会自动出现。这里补上一个**进页自动触发**：
     * 当当前歌单是「我喜欢」（`musicSheet.id === defaultSheet.id`）且列表已加载完成
     * （`state === FINISHED`，避免用空列表去规划导致重复提交）时，静默拉取一次。
     *
     * ## 约束（都在 `maybeAutoMergeLiked` / `maybeTriggerAutoMergeOnFavoriteEnter` 内部保证）
     * - 1 分钟节流：反复进出本页只触发一次（启动那次也共用同一窗口）；
     * - 仅对**已登录且被勾选**的平台拉取；
     * - 失败 / 限流**静默**，不弹 toast；
     * - 与手动「同步」共享 inFlight 去重，不并发重复拉；
     * - 只加不删、去重仍由 `planLikedMerge` 保证。
     *
     * 用 `listRef` 取当前完整列表（列表在合并后会刷新），effect 只依赖
     * 「是否我喜欢页 / 是否加载完成」，避免列表变化触发反复请求。
     * 页面条件（是不是「我喜欢」、是否加载完成）由触发模块统一判定，便于单测覆盖。
     */
    const listRef = useRef(list);
    listRef.current = list;
    const isFavoriteSheet = musicSheet?.id === defaultSheet.id;
    useEffect(() => {
        void maybeTriggerAutoMergeOnFavoriteEnter({
            isFavoriteSheet,
            pageReady: state === RequestStateCode.FINISHED,
            readLocalSongs: () => listRef.current,
        });
    }, [isFavoriteSheet, state]);

    /**
     * 这个歌单在**库里是否真的存在**。
     *
     * 为什么要有这一层：`MusicSheetlikeView` 的 6 个使用方里，只有
     * `local-sheet`（我的歌单 / 订阅 / 聚合）传的是从 `musicSheetsStore` 出来的真实歌单；
     * `remote-sheet`（平台歌单）、`album-view`（专辑）、`toplist-detail`（榜单）、
     * `recently-play`、`feed-view` 传的都是**临时造的虚拟歌单**，`id` 不是库里的行。
     *
     * 虚拟歌单点「编辑 → 保存」的后果（`backend/index.ts` 的 `updateSheet`）：
     * Dexie `.update(不存在的 id)` 是 no-op，但紧接着的 `produce` 在
     * `findIndex === -1` 时会 `draft.push(newData)` —— 而 EditSheet 传的 `newData`
     * 只有 `{ title, description }`（**没有 id / platform**），于是内存里多出一条
     * 没有身份的幽灵歌单，侧栏「我的歌单」立刻多一条、点进去空白。
     * 换封面同理（写 `customCover` 落不到任何实体）。
     *
     * 所以判定口径不是「有没有 id」（虚拟歌单也有 id），而是「这个 id 在不在库里」。
     *
     * 库里歌单 id 的取值只有两类：`nanoid()`（21 字符随机串，见 `backend.addSheet` /
     * `upsertSubscribedSheet` / `createAggregateSheet`）与固定的 `"favorite"`。
     * 专辑 / 榜单 / 平台歌单的 id 是平台侧的数字或短串，实际不可能撞上。
     */
    const allSheets = MusicSheet.frontend.useAllSheets();
    const existsInStore = useMemo(
        () => isSheetInStore(musicSheet?.id, allSheets),
        [allSheets, musicSheet?.id],
    );

    /**
     * 这个歌单页能做什么：三项**独立**能力，判定见 `./sheet-exists`。
     *
     * | 能力 | 谁有 |
     * | --- | --- |
     * | `canEditMeta` 改名 / 简介 / 聚合订阅源 | 本地 / 我喜欢 / 订阅 / 聚合（都是真实行） |
     * | `canRemoveSongs` 删歌（批量 + 行内） | 只有「收藏」语义：本地 / 我喜欢 / 聚合快照 |
     * | `canChangeCover` 换封面 | 真实行（订阅 / 聚合写 `customCover` 是有效的） |
     *
     * 「收藏 vs 订阅」不是单看 `type`，而是 `(type, aggregateMode)` 两维：
     * `subscribed` 与 `aggregate + aggregateMode: "subscribe"` 是订阅（只读）；
     * `local` 与 `aggregate + aggregateMode: "snapshot"`（含缺省，即全部老数据）是收藏（可编辑）。
     * 所以聚合歌单**默认变成可编辑**，只有显式标了聚合订阅的才恒只读。
     *
     * 虚拟歌单（平台歌单 / 专辑 / 榜单 / 最近播放 / feed）三项全否 —— 写出去只会产幽灵数据。
     * 「批量」入口不在这三项里：它对**所有**歌单恒开（批量播放 / 添加 / 下载都有效）。
     */
    const { canEditMeta, canRemoveSongs, canChangeCover } = resolveSheetCapabilities({
        type: musicSheet?.type,
        aggregateMode: musicSheet?.aggregateMode,
        existsInStore,
        canEditMetaProp,
        canChangeCoverProp,
    });

    /** 选中的歌曲对象 */
    const selectedSongs = useMemo(
        () => list.filter((item) => selectedKeys.has(getMusicSelectionKey(item))),
        [list, selectedKeys],
    );

    useEffect(() => {
        return () => {
            offsetHeightStore.setValue(initValue);
        };
    }, []);

    // 歌曲列表变了（切歌单）就退出多选，避免选中集残留到别的歌单
    useEffect(() => {
        setSelecting(false);
        setSelectedKeys(new Set());
    }, [musicSheet?.id]);

    /** 退出多选 */
    const exitSelecting = () => {
        setSelecting(false);
        setSelectedKeys(new Set());
    };

    /** 全选 / 取消全选 */
    const toggleSelectAll = () => {
        if (selectedKeys.size === list.length) {
            setSelectedKeys(new Set());
        } else {
            setSelectedKeys(new Set(list.map((item) => getMusicSelectionKey(item))));
        }
    };

    /** 批量添加到其他歌单 */
    const batchAddToSheet = () => {
        if (selectedSongs.length === 0) {
            return;
        }
        showModal("AddMusicToSheet", { musicItems: selectedSongs });
    };

    /** 批量下载 */
    const batchDownload = async () => {
        if (selectedSongs.length === 0) {
            return;
        }
        await Downloader.startDownload(selectedSongs);
        toast.success(`已加入下载队列：${selectedSongs.length} 首`);
    };

    /** 批量收藏 */
    const batchFavorite = async () => {
        if (selectedSongs.length === 0) {
            return;
        }
        await MusicSheet.frontend.addMusicToFavorite(selectedSongs);
        toast.success(`已收藏 ${selectedSongs.length} 首`);
    };

    /**
     * 批量从当前歌单移除（订阅语义 / 虚拟歌单不允许，按钮也不会出现）。
     *
     * ## 「我喜欢」为什么单独走一条路
     *
     * `canRemoveSongs` 对「我喜欢」是 `true`（它在库里、也不是订阅语义），所以批量移除
     * 按钮会出现。但「我喜欢」的删除**不只是本地删歌**：用户点♥️时我们已把收藏同步到
     * 平台账号（`@renderer/core/like-sync`），这里若走通用的 `removeMusicFromSheet`，
     * 平台侧的收藏永远不会被取消 —— 界面上歌没了、账号里还在，且没有任何提示。
     *
     * 行内垃圾桶没有这个问题（`MusicList` 的 `resolveCanRemoveFromSheet` 对
     * 「我喜欢」直接返回 `false`，删歌只能走♥️），所以只有批量入口需要这道分流。
     *
     * ## 现在多一步「二次确认」（用户要求）
     *
     * 取消平台收藏是**不可逆**的（平台没有撤销接口），所以「我喜欢」的批量删除
     * 不再直接执行，而是弹 {@link BatchUnlikeConfirm}：
     * - 「确认取消并同步到平台」→ 链路 A（写平台）；
     * - 「确认取消仅本地生效」→ 链路 B（纯本地）；
     * - 「取消」→ 什么都不做。
     *
     * 普通歌单（非「我喜欢」）没有平台账号这一层，保持原来的「点了就删」，
     * 不额外增加一次弹窗。
     */

    /**
     * 链路 A（**会写平台账号**）：取消喜欢。
     *
     * `removeMusicFromFavorite` 的语义是「先写本地，成功后再 fire-and-forget 通知平台」，
     * 所以平台写失败**不会**回滚已经删掉的本地条目（链路里也绝不会把歌加回来）。
     */
    const removeSelectedBySyncingToPlatform = async (songs: IMusic.IMusicItem[]) => {
        return MusicSheet.frontend.removeMusicFromFavorite(songs);
    };

    /**
     * 链路 B（**纯本地，绝不发平台请求**）：只从本地歌单里删掉这些歌。
     *
     * 与链路 A 是两个不同的 API，不是同一个函数换文案：
     * `removeMusicFromSheet` 只动 IndexedDB，`like-sync` 的同步链路根本不会被触发。
     * 代价是本地与平台状态会不一致（用户已被告知，见弹窗正文）。
     */
    const removeSelectedLocallyOnly = async (
        songs: IMusic.IMusicItem[],
        sheetId: string,
    ) => {
        return MusicSheet.frontend.removeMusicFromSheet(songs, sheetId);
    };

    /**
     * 弹窗里点了某一颗按钮。
     *
     * 顺序：**先关弹窗**（无副作用的 UI 动作）→ 再按选择执行。
     * 这样「取消」不会产生任何 IO，「本地写失败」也只在执行阶段抛出。
     */
    const handleBatchUnlikeChoice = async (choice: BatchUnlikeChoice) => {
        hideModal();
        if (choice === "cancel") {
            return;
        }
        const songs = selectedSongs;
        const sheetId = musicSheet?.id;
        if (songs.length === 0 || !sheetId) {
            return;
        }
        try {
            const result = await runBatchUnlike(choice, songs, sheetId, {
                removeFromFavorite: removeSelectedBySyncingToPlatform,
                removeLocal: removeSelectedLocallyOnly,
            });
            if (!result.executed) {
                if (result.skipped === "over_limit") {
                    // UI 已经把「同步」按钮禁掉了，这里只是兜住「绕过 UI 直接调用」的路径
                    toast.warn(
                        t("like_sync.batch_unlike_over_limit", {
                            count: songs.length,
                            limit: BATCH_UNLIKE_PLATFORM_LIMIT,
                        }),
                    );
                }
                return;
            }
            toast.success(
                choice === "local"
                    ? `已移除 ${songs.length} 首（仅本地，平台未同步）`
                    : `已移除 ${songs.length} 首`,
            );
            exitSelecting();
        } catch (error) {
            // 本地写库失败才可能走到这里；平台失败是 fire-and-forget，不会 reject
            toast.error(
                `取消失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    };

    const batchRemove = async () => {
        if (selectedSongs.length === 0) {
            return;
        }
        // 防御：按钮已经按 `canRemoveSongs` 隐藏，这里再拦一次，避免从别处调到
        if (!canRemoveSongs || !musicSheet?.id) {
            toast.warn("这个歌单的内容不能手动删除");
            return;
        }
        if (resolveRemoveMusicTarget(musicSheet.id) === "favorite") {
            /**
             * 「我喜欢」：**先弹三按钮确认**，不在这里执行任何删除。
             * 真正执行在 {@link handleBatchUnlikeChoice}（用户选完之后）。
             */
            showModal("Base", {
                defaultClose: false,
                withBlur: false,
                children: (
                    <BatchUnlikeConfirm
                        count={selectedSongs.length}
                        onChoose={(choice) => {
                            void handleBatchUnlikeChoice(choice);
                        }}
                    ></BatchUnlikeConfirm>
                ),
            });
            return;
        }
        await MusicSheet.frontend.removeMusicFromSheet(selectedSongs, musicSheet.id);
        toast.success(`已移除 ${selectedSongs.length} 首`);
        exitSelecting();
    };

    /**
     * 标记「这次播放来自哪个歌单」。
     *
     * 回响的「常听歌单」只认 `context === "sheet"` + `contextId`，
     * 不设的话所有歌单播放都会被归到 `queue`，统计项永远是空的。
     * 切歌时不要重置它（见 `trackPlayer.setPlayContext` 的注释）。
     */
    const markSheetContext = () => {
        if (musicSheet?.id) {
            trackPlayer.setPlayContext({ type: "sheet", sheetId: musicSheet.id });
        }
    };

    /** 播放全部 */
    const playAll = () => {
        if (list.length) {
            markSheetContext();
            trackPlayer.playMusicWithReplaceQueue(list, undefined, { source: "play_all" });
        }
    };

    /** 随机播放：先切成随机模式，再起播；否则 replaceQueue 内部不会打乱 */
    const playShuffle = () => {
        if (!list.length) {
            return;
        }
        markSheetContext();
        trackPlayer.setRepeatMode(RepeatMode.Shuffle);
        trackPlayer.playMusicWithReplaceQueue(list, undefined, { source: "play_all" });
    };

    /**
     * 批量播放：选中优先，没选就播全部
     *
     * 这里原来还有一个「下载全部」（页头那个一点就整单开跑的按钮），已按用户要求
     * 连同按钮一起删除 —— 整单下载必须先经「批量」确认，走下面的 `batchDownload`。
     */
    const batchPlay = () => {
        const target = selectedSongs.length ? selectedSongs : list;
        if (target.length) {
            markSheetContext();
            trackPlayer.playMusicWithReplaceQueue(target, undefined, { source: "play_all" });
        }
    };

    const actionsNode = (
        <SheetActions
            canRemove={canRemoveSongs}
            favoriteAction={
                musicSheet?.id === defaultSheet.id ? (
                    <LikedMergeAction localSongs={list}></LikedMergeAction>
                ) : undefined
            }
            onEdit={
                canEditMeta
                    ? () =>
                        showModal("EditSheet", {
                            sheetId: musicSheet?.id,
                            title: musicSheet?.title ?? "",
                            description: musicSheet?.description,
                            type: musicSheet?.type,
                            // 聚合形态决定「能不能挂收藏歌单当来源」，必须传下去
                            aggregateMode: musicSheet?.aggregateMode,
                            aggregateSources: musicSheet?.aggregateSources,
                        })
                    : undefined
            }
            selecting={selecting}
            count={selectedKeys.size}
            disabled={list.length === 0}
            onPlayAll={playAll}
            onShuffle={playShuffle}
            onEnterBatch={() => setSelecting(true)}
            onBatchPlay={batchPlay}
            onBatchAdd={batchAddToSheet}
            onBatchDownload={batchDownload}
            onBatchRemove={batchRemove}
            extra={options}
        ></SheetActions>
    );

    return (
        <div
            className="music-sheetlike-view--container"
            data-selecting={selecting ? "true" : "false"}
        >
            {/**
             * 普通模式：按钮组挂在封面右侧、贴着封面底边；
             * 批量模式：封面整个收起，按钮组单独占一行，右侧给「退出批量操作」。
             */}
            {selecting ? (
                <div className="sheet-batch-bar">
                    {actionsNode}
                    <button
                        type="button"
                        className="sheet-batch-bar--exit"
                        onClick={exitSelecting}
                    >
                        退出批量操作
                    </button>
                </div>
            ) : (
                <Header
                    hidePlatform={hidePlatform}
                    hideCoverEdit={!canChangeCover}
                    musicSheet={musicSheet}
                    musicList={list}
                    actions={actionsNode}
                ></Header>
            )}

            <Body
                musicList={list}
                musicSheet={musicSheet}
                state={state}
                onLoadMore={onLoadMore}
                options={options}
                canRemoveSongs={canRemoveSongs}
                extraColumns={extraColumns}
                selectable={selecting}
                selectedKeys={selectedKeys}
                onSelectionChange={setSelectedKeys}
                selection={{
                    selecting,
                    count: selectedKeys.size,
                    total: list.length,
                    allSelected: list.length > 0 && selectedKeys.size === list.length,
                    exit: exitSelecting,
                    toggleAll: toggleSelectAll,
                }}
            ></Body>
        </div>
    );
}
