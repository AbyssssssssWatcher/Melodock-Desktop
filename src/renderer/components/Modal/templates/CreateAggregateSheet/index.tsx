import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "react-toastify";
import { localPluginName } from "@/common/constant";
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
    AGGREGATE_MODE_OPTIONS,
    buildAggregateSourceMeta,
    groupSheetsForAggregate,
    resolveAggregateMode,
    type IAggregateSheetLike,
} from "@/renderer/core/music-sheet/aggregate-mode";
import logger from "@shared/logger/renderer";
import SvgAsset from "@/renderer/components/SvgAsset";
import { hideModal } from "../..";
import Base from "../Base";
import "./index.scss";

/**
 * 新增聚合歌单。
 *
 * 从**任意**歌单里挑至少两个，把它们的曲目合并去重，生成一条
 * `type: "aggregate"` 的歌单。**名称由用户自己填**（产品裁决：不自动生成）。
 *
 * ## 来源与形态（用户新定义）
 * 列表按「我的订阅」「我的收藏」两组列出，聚合歌单**不列**（不能嵌套聚合）。
 * 形态由来源的组合决定，判定见 `core/music-sheet/aggregate-mode.ts`：
 * - **全选订阅** → 二选一：「聚合为收藏（本地快照，可编辑）」/「聚合为订阅（持续同步，只读）」，
 *   默认「聚合为订阅」；
 * - **全选收藏 或 混选** → 固定聚合为收藏，不显示选择器，只给一句说明。
 *
 * 原因不是简化：收藏歌单没有 `sourcePlatform / sourceListId`，写进 `aggregateSources`
 * 只能用占位平台，刷新链路取不到内容 —— 掺了一个收藏歌单，「跟随源同步」就是假承诺。
 *
 * 去重口径用 `mergeAggregateMusicList`（**无界口径**）：键 = `歌名|歌手|专辑`，不含平台，
 * 因此三个平台导入的同一首歌只留一条；专辑缺失时长兜底。
 *
 * ⚠️ **必须先水合再合并**：`useAllSheets()[].musicList` 落库形态只有 `{platform, id}`，
 * 直接拿去按歌名/歌手/专辑去重会全部落到空身份、一条都合并不掉（用户报的「777 首一首没去重」）。
 * 完整元信息在 `musicStore`，入口是 `frontend.getSheetSongsForMerge`。
 */
export default function CreateAggregateSheet() {
    const allSheets = MusicSheet.frontend.useAllSheets();
    const navigate = useNavigate();

    /** 两组可选来源（订阅组 + 收藏组，聚合歌单已排除） */
    const groups = useMemo(
        () => groupSheetsForAggregate((allSheets ?? []) as IAggregateSheetLike[]),
        [allSheets],
    );
    /** 扁平化后的全部可选项（用于按勾选顺序取回对象） */
    const selectable = useMemo(
        () => [...groups.subscribed, ...groups.collection],
        [groups],
    );

    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [name, setName] = useState("");
    const [busy, setBusy] = useState(false);
    /** 用户手动选的形态；null = 还没选过，用判定结果里的默认值 */
    const [modeChoice, setModeChoice] = useState<AggregateMode | null>(null);

    const toggle = (id: string) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });
    };

    const chosen = selectable.filter((item) => selected.has(item.id));
    /** 形态判定：默认形态 / 可选形态 / 提示 */
    const resolution = resolveAggregateMode(chosen);
    /**
     * 实际生效的形态。
     *
     * 不把 `modeChoice` 塞进 state 同步（`useEffect` 里改状态会先渲染一帧错的），
     * 而是在渲染时取「用户选过且仍在允许范围内」的值，否则退回默认值 ——
     * 这样勾选变化时（例如从全订阅改成混选）选择器一消失，形态立刻回到 `snapshot`。
     */
    const aggregateMode: AggregateMode =
        modeChoice && resolution.options.includes(modeChoice)
            ? modeChoice
            : resolution.mode;

    const canCreate = selected.size >= 2 && name.trim().length > 0 && !busy;

    /** 「订阅」/「收藏」两个字，用于按钮与 toast，避免同一串三元写三遍 */
    const modeName = aggregateMode === "subscribe" ? "订阅" : "收藏";
    /** 底部主按钮文案 */
    const createText = busy ? "生成中…" : `生成聚合${modeName}歌单`;

    const handleCreate = async () => {
        if (!canCreate) {
            return;
        }
        setBusy(true);
        try {
            // ⚠️ 必须水合：useAllSheets 的 musicList 只有 {platform, id}，
            // 拿空壳去按歌名/歌手/专辑去重会一条都不合并。
            const sheetGroups = await MusicSheet.frontend.getSheetSongsForMerge(
                chosen.map((item) => item.id),
            );
            const songs = flattenSheetSongs(sheetGroups);
            // 来源歌单在弹窗打开期间可能被取消订阅 / 删除：聚合会静默少掉整张，
            // 用户只会看到「数量比预期小」，所以要明确告诉他。
            const issues = collectSheetSongsIssues(sheetGroups);
            if (issues.length) {
                toast.warn(
                    `有 ${issues.length} 个来源歌单已不可用，聚合结果未包含它们的曲目`,
                );
            }
            const { musicList: merged, total, unmergeable, hydrated } =
                mergeAggregateMusicList(songs, {
                    preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
                });
            if (!hydrated) {
                // 走到这里说明曲目没水合成功（通常是从 musicList thin refs 直接读的），
                // 聚合结果会「一首都没合并」，必须留日志。
                logger.logError(
                    "music-sheet:aggregate",
                    new Error(
                        `聚合曲目未水合：${unmergeable}/${total} 条缺身份信息，去重可能失效`,
                    ),
                );
            }
            const cover = chosen.find((item) => item.artwork)?.artwork;

            const result = await MusicSheet.frontend.createAggregateSheet({
                title: name.trim(),
                description: `由 ${chosen.length} 个${modeName}歌单聚合而成`,
                cover,
                aggregateSources: chosen.map((item) => buildAggregateSourceMeta(item)),
                musicList: merged,
                allowEmpty: true,
                aggregateMode,
            });

            toast.success(`已生成聚合${modeName}歌单（${merged.length} 首）`);
            hideModal();
            navigate(
                `/main/musicsheet/${encodeURIComponent(localPluginName)}/${encodeURIComponent(result.sheetId)}`,
            );
        } catch (e) {
            toast.error(`生成失败：${(e as Error)?.message ?? "未知错误"}`);
        } finally {
            setBusy(false);
        }
    };

    /**
     * 渲染一组来源。
     *
     * @param title 组标题
     * @param items 组内歌单
     * @param emptyText 组内为空时的文案
     * @returns 组标题 + 列表
     */
    const renderGroup = (
        title: string,
        items: IAggregateSheetLike[],
        emptyText: string,
    ) => (
        <div className="aggregate-modal--group">
            <div className="aggregate-modal--group-head">
                <span>{title}</span>
                <span className="aggregate-modal--count">{items.length} 个</span>
            </div>
            {items.length === 0 ? (
                <div className="aggregate-modal--group-empty">{emptyText}</div>
            ) : (
                items.map((item) => (
                    <label
                        key={item.id}
                        className="aggregate-modal--item"
                        data-selected={selected.has(item.id)}
                    >
                        <input
                            type="checkbox"
                            checked={selected.has(item.id)}
                            onChange={() => toggle(item.id)}
                        />
                        <div className="aggregate-modal--item-cover">
                            {item.artwork ? (
                                <img src={item.artwork} alt="" />
                            ) : (
                                <SvgAsset iconName="musical-note" size={16}></SvgAsset>
                            )}
                        </div>
                        <div className="aggregate-modal--item-info">
                            <span className="aggregate-modal--item-title">
                                {item.title}
                                {item.type === "favorite" ? (
                                    <span className="aggregate-modal--item-tag">我喜欢</span>
                                ) : null}
                            </span>
                            <span className="aggregate-modal--item-sub">
                                {item.musicList?.length ?? 0} 首 ·{" "}
                                {item.type === "subscribed"
                                    ? (item.sourcePlatform ?? "—")
                                    : "本地"}
                            </span>
                        </div>
                    </label>
                ))
            )}
        </div>
    );

    return (
        <Base defaultClose>
            <div className="aggregate-modal">
                <div className="aggregate-modal--header">
                    <span>新增聚合歌单</span>
                    <button type="button" onClick={hideModal} title="关闭">
                        <SvgAsset iconName="x-mark" size={16}></SvgAsset>
                    </button>
                </div>

                <p className="aggregate-modal--desc">
                    把多个歌单合并成一个统一浏览的歌单。全部选订阅歌单时可以选「聚合为订阅」，
                    之后内容跟着来源持续同步；混合或只选收藏时，会生成可编辑的本地收藏。
                </p>

                <label className="aggregate-modal--field">
                    <span>歌单名称</span>
                    <input
                        autoFocus
                        value={name}
                        maxLength={60}
                        placeholder="给聚合歌单起个名字"
                        onChange={(e) => setName(e.target.value)}
                    />
                </label>

                <div className="aggregate-modal--list-head">
                    <span>选择来源歌单</span>
                    <span className="aggregate-modal--count">已选 {selected.size} 个</span>
                </div>

                <div className="aggregate-modal--list">
                    {selectable.length < 2 ? (
                        <div className="aggregate-modal--empty">
                            至少需要 2 个歌单才能聚合，先去「导入歌单」添加，或新建一个收藏歌单。
                        </div>
                    ) : (
                        <>
                            {renderGroup(
                                "我的订阅",
                                groups.subscribed,
                                "暂无订阅歌单",
                            )}
                            {renderGroup(
                                "我的收藏",
                                groups.collection,
                                "暂无收藏歌单",
                            )}
                        </>
                    )}
                </div>

                {/* 只有全选订阅时才给形态选择器（见文件头的成因说明） */}
                {resolution.options.length > 0 ? (
                    <div className="aggregate-modal--mode">
                        <div className="aggregate-modal--mode-head">聚合为</div>
                        <div className="aggregate-modal--mode-options">
                            {AGGREGATE_MODE_OPTIONS.filter((option) =>
                                resolution.options.includes(option.value),
                            ).map((option) => (
                                <button
                                    key={option.value}
                                    type="button"
                                    className="aggregate-modal--mode-item"
                                    data-active={aggregateMode === option.value}
                                    onClick={() => setModeChoice(option.value)}
                                >
                                    <span className="aggregate-modal--mode-title">
                                        {option.title}
                                    </span>
                                    <span className="aggregate-modal--mode-desc">
                                        {option.desc}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </div>
                ) : null}

                {resolution.hint ? (
                    <p className="aggregate-modal--hint">{resolution.hint}</p>
                ) : null}

                {selected.size < 2 ? (
                    <p className="aggregate-modal--hint">至少选择 2 个歌单</p>
                ) : null}

                <div className="aggregate-modal--footer">
                    <button type="button" className="aggregate-modal--btn" onClick={hideModal}>
                        取消
                    </button>
                    <button
                        type="button"
                        className="aggregate-modal--btn aggregate-modal--btn-primary"
                        disabled={!canCreate}
                        onClick={handleCreate}
                    >
                        {createText}
                    </button>
                </div>
            </div>
        </Base>
    );
}
