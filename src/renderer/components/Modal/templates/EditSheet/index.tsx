import { useMemo, useState } from "react";
import { toast } from "react-toastify";
import MusicSheet from "@/renderer/core/music-sheet";
import {
    AGGREGATE_PREFER_PLATFORMS,
    mergeAggregateMusicList,
} from "@/renderer/core/music-sheet/aggregate-dedupe";
import {
    collectSheetSongsIssues,
    flattenSheetSongs,
} from "@/renderer/core/music-sheet/aggregate-hydrate";
import {
    buildAggregateSourceMeta,
    groupSheetsForAggregate,
    type IAggregateSheetLike,
} from "@/renderer/core/music-sheet/aggregate-mode";
import logger from "@shared/logger/renderer";
import SvgAsset from "@/renderer/components/SvgAsset";
import { hideModal } from "../..";
import Base from "../Base";
import "./index.scss";

interface IProps {
    sheetId: string;
    title: string;
    description?: string;
    /** 歌单类型，聚合歌单额外管理订阅源 */
    type?: string;
    /** 聚合形态（仅聚合歌单有意义；缺省 = snapshot） */
    aggregateMode?: AggregateMode;
    aggregateSources?: ISheet.IAggregateSourceMeta[];
}

/** 用 sourcePlatform + sourceListId 作为订阅源的唯一键 */
function sourceKey(source: ISheet.IAggregateSourceMeta) {
    return `${source.source}:${source.sourceListId}`;
}

/**
 * 编辑歌单。
 *
 * 本地 / 订阅 / 聚合歌单都能改名称与简介；聚合歌单还能增删来源，
 * 改完来源会按现有歌单的本地缓存重算一次内容。
 *
 * ## 来源列表也分组（与「新增聚合歌单」同口径）
 * - 「聚合为订阅」（`aggregateMode === "subscribe"`）：**只列订阅歌单**。
 *   这种聚合的刷新链路是「拿 `aggregateSources` 里的 `(sourcePlatform, sourceListId)`
 *   去请求远端」，收藏歌单没有源信息，塞进去只能写占位平台，刷新永远失败 ——
 *   等于给用户造一个假订阅。
 * - 「聚合为收藏」（缺省 / `snapshot`）：两组都列。本地快照只看当前内容，
 *   来源混着收藏/订阅都成立，用户随时能手动增删。
 */
export default function EditSheet(props: IProps) {
    const { sheetId, title, description, type, aggregateMode, aggregateSources = [] } = props;
    const [name, setName] = useState(title);
    const [desc, setDesc] = useState(description ?? "");
    const [sources, setSources] =
        useState<ISheet.IAggregateSourceMeta[]>(aggregateSources);
    const [busy, setBusy] = useState(false);

    const allSheets = MusicSheet.frontend.useAllSheets();
    const groups = useMemo(
        () => groupSheetsForAggregate((allSheets ?? []) as IAggregateSheetLike[]),
        [allSheets],
    );

    const isAggregate = type === "aggregate";
    /** 聚合订阅 = 只读 + 只能挂订阅来源；缺省按收藏（老数据）处理 */
    const isSubscribeAggregate = isAggregate && aggregateMode === "subscribe";
    /** 可当来源的歌单（按聚合形态收窄，见文件头） */
    const candidates = useMemo(
        () =>
            isSubscribeAggregate
                ? groups.subscribed
                : [...groups.subscribed, ...groups.collection],
        [groups, isSubscribeAggregate],
    );

    const canSave = name.trim().length > 0 && !busy;

    const availableSources = candidates.filter(
        (item) =>
            !sources.some(
                (source) => source.sourceListId === (item.sourceListId ?? item.id),
            ),
    );

    const addSource = (sheet: IAggregateSheetLike) => {
        setSources((prev) => [...prev, buildAggregateSourceMeta(sheet)]);
    };

    /**
     * 调整来源顺序（上下移动一位）。
     *
     * 顺序不是装饰：`rebuildAggregateList()` 按 `sources` 顺序把各歌单曲目
     * 依次拼接，所以这里的上下顺序**就是聚合歌单里歌曲的先后顺序**。
     *
     * @param index 当前下标
     * @param delta -1 = 上移，1 = 下移
     */
    const moveSource = (index: number, delta: number) => {
        setSources((prev) => {
            const target = index + delta;
            if (target < 0 || target >= prev.length) {
                return prev;
            }
            const next = [...prev];
            [next[index], next[target]] = [next[target], next[index]];
            return next;
        });
    };

    /**
     * 按当前来源重算聚合内容（无界口径：跨平台同曲合并成一条）。
     *
     * ⚠️ 曲目必须先水合：`useAllSheets()` 的 `musicList` 只有 `{platform, id}`；
     * 拿空壳去按歌名/歌手/专辑去重会一条都不合并。
     */
    const rebuildAggregateList = async () => {
        const sheetIds: string[] = [];
        /** 来源里指向的歌单已经不在了（取消订阅 / 删掉了） */
        let missingSourceCount = 0;
        for (const source of sources) {
            const sheet = candidates.find(
                (item) => (item.sourceListId ?? item.id) === source.sourceListId,
            );
            if (sheet) {
                sheetIds.push(sheet.id);
            } else {
                missingSourceCount++;
            }
        }
        const sheetGroups = await MusicSheet.frontend.getSheetSongsForMerge(sheetIds);
        const issues = collectSheetSongsIssues(sheetGroups);
        const missingCount = missingSourceCount + issues.length;
        if (missingCount > 0) {
            // 来源丢失会让聚合静默少数据，必须让用户知道（而不是只看到数量变小）。
            toast.warn(`有 ${missingCount} 个来源已不可用，聚合结果未包含它们的曲目`);
        }
        const { musicList, total, unmergeable, hydrated } = mergeAggregateMusicList(
            flattenSheetSongs(sheetGroups),
            { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
        );
        if (!hydrated) {
            logger.logError(
                "music-sheet:aggregate",
                new Error(
                    `聚合曲目未水合：${unmergeable}/${total} 条缺身份信息，去重可能失效`,
                ),
            );
        }
        await MusicSheet.frontend.replaceSheetMusicList(sheetId, musicList, {
            allowEmpty: true,
        });
    };

    const handleSave = async () => {
        if (!canSave) {
            return;
        }
        setBusy(true);
        try {
            await MusicSheet.frontend.updateSheet(sheetId, {
                title: name.trim(),
                description: desc.trim(),
            });
            if (isAggregate) {
                await MusicSheet.frontend.updateAggregateMeta(sheetId, {
                    aggregateSources: sources,
                });
                await rebuildAggregateList();
            }
            toast.success("已保存");
            hideModal();
        } catch (e) {
            toast.error(`保存失败：${(e as Error)?.message ?? "未知错误"}`);
        } finally {
            setBusy(false);
        }
    };

    /**
     * 渲染一组可添加的来源。
     *
     * @param emptyText 组内没有可加项时的文案
     * @param items 组内歌单
     * @returns 列表项
     */
    const renderAddable = (emptyText: string, items: IAggregateSheetLike[]) =>
        items.length === 0 ? (
            <div className="edit-sheet-modal--empty">{emptyText}</div>
        ) : (
            items.map((item) => (
                <button
                    key={item.id}
                    type="button"
                    className="edit-sheet-modal--add-source"
                    onClick={() => addSource(item)}
                >
                    <SvgAsset iconName="plus" size={14}></SvgAsset>
                    <span>{item.title}</span>
                </button>
            ))
        );

    const addableSubscribed = availableSources.filter((item) => item.type === "subscribed");
    const addableCollection = availableSources.filter((item) => item.type !== "subscribed");

    return (
        <Base defaultClose>
            <div className="edit-sheet-modal">
                <div className="edit-sheet-modal--header">
                    <span>编辑歌单</span>
                    <button type="button" onClick={hideModal} title="关闭">
                        <SvgAsset iconName="x-mark" size={16}></SvgAsset>
                    </button>
                </div>

                <label className="edit-sheet-modal--field">
                    <span>歌单名称</span>
                    <input
                        autoFocus
                        value={name}
                        maxLength={60}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="歌单名称"
                    />
                </label>

                <label className="edit-sheet-modal--field">
                    <span>简介</span>
                    <textarea
                        value={desc}
                        maxLength={500}
                        rows={3}
                        onChange={(e) => setDesc(e.target.value)}
                        placeholder="写点什么介绍这个歌单"
                    />
                </label>

                {isAggregate ? (
                    <div className="edit-sheet-modal--sources">
                        <div className="edit-sheet-modal--sources-head">
                            来源歌单
                            <span className="edit-sheet-modal--mode-tag">
                                {isSubscribeAggregate
                                    ? "聚合为订阅 · 跟随来源持续同步 · 只读"
                                    : "聚合为收藏 · 本地快照 · 可编辑"}
                            </span>
                        </div>
                        {sources.length === 0 ? (
                            <div className="edit-sheet-modal--empty">
                                还没有来源，从下面添加至少两个。
                            </div>
                        ) : (
                            sources.map((source, index) => (
                                <div
                                    key={sourceKey(source)}
                                    className="edit-sheet-modal--source"
                                >
                                    <span>{source.name ?? source.sourceListId}</span>
                                    <div className="edit-sheet-modal--source-actions">
                                        <button
                                            type="button"
                                            title="上移（歌曲会更靠前）"
                                            disabled={index === 0}
                                            onClick={() => moveSource(index, -1)}
                                        >
                                            <span aria-hidden="true">↑</span>
                                        </button>
                                        <button
                                            type="button"
                                            title="下移（歌曲会更靠后）"
                                            disabled={index === sources.length - 1}
                                            onClick={() => moveSource(index, 1)}
                                        >
                                            <span aria-hidden="true">↓</span>
                                        </button>
                                        <button
                                            type="button"
                                            title="移除这个来源"
                                            onClick={() =>
                                                setSources((prev) =>
                                                    prev.filter(
                                                        (it) =>
                                                            sourceKey(it) !==
                                                            sourceKey(source),
                                                    ),
                                                )
                                            }
                                        >
                                            <SvgAsset iconName="trash" size={14}></SvgAsset>
                                        </button>
                                    </div>
                                </div>
                            ))
                        )}

                        <div className="edit-sheet-modal--sources-head">从「我的订阅」添加</div>
                        {renderAddable("没有更多可添加的订阅歌单。", addableSubscribed)}

                        {isSubscribeAggregate ? null : (
                            <>
                                <div className="edit-sheet-modal--sources-head">
                                    从「我的收藏」添加
                                </div>
                                {renderAddable(
                                    "没有更多可添加的收藏歌单。",
                                    addableCollection,
                                )}
                            </>
                        )}
                    </div>
                ) : null}

                <div className="edit-sheet-modal--footer">
                    <button type="button" className="edit-sheet-modal--btn" onClick={hideModal}>
                        取消
                    </button>
                    <button
                        type="button"
                        className="edit-sheet-modal--btn edit-sheet-modal--btn-primary"
                        disabled={!canSave}
                        onClick={handleSave}
                    >
                        {busy ? "保存中…" : "保存"}
                    </button>
                </div>
            </div>
        </Base>
    );
}
