/**
 * @file components/MusicSheetlikeView/components/LikedDuplicates/index.tsx
 * @description
 * 「清理重复项」小窗：把「我喜欢」里**可能重复**的歌曲按「同一首歌」分组列出，
 * 一行 = 一个平台上的那一条，行尾两个按钮分别代表**两种完全不同的删除语义**。
 *
 * ## 为什么是弹窗，而不是一键批量删
 *
 * 改造前那个按钮只弹一句「将移除 N 条，只调整本地列表」的确认框，用户看不到删的是谁，
 * 也无法选择「哪条保留、哪条清掉」。同一首歌跨平台重复时，人们真正想删的往往是
 * **另一家那一条**，而不是列表里靠后的那条。所以改成：
 * 分组 → 逐行展示 → 逐行决定 —— 一键全删永远不是答案。
 *
 * ## 每行两个按钮（语义见 `core/like-sync/duplicate-actions.ts`）
 *
 * | 按钮 | 做什么 | 平台 |
 * | --- | --- | --- |
 * | 🗑 垃圾桶 | 只从本地「我喜欢」删掉这一条 | **绝不触达平台** |
 * | ♥️ 心 | 取消喜欢：本地删 + 取消该歌在自身平台账号里的收藏（带 `notify`） | 会写平台 |
 *
 * 两个按钮都**不直接执行**：先变成行内「确认 / 取消」二段式（危险操作二次确认），
 * 否则垃圾桶和♥️只隔 8px，误点一下就把平台收藏取消了。
 *
 * ## 实时刷新（这里没有本地副本）
 *
 * 列表数据来自 `MusicSheet.frontend.useMusicSheet(sheetId)` —— 它订阅的是
 * `updateSheetDetailCallbacks`，而删歌 API 内部会 `refetchSheetDetail`。
 * 所以删完一条，**这个弹窗**（以及页面里的「x 首可能重复」计数）会自动重算，
 * 不需要手工 `setState`，也不存在「弹窗删了、外面还显示旧计数」的不同步。
 *
 * ## 弹窗容器复用既有框架
 *
 * 由调用方 `showModal("Base", { children: <LikedDuplicatesDialog /> })` 打开
 * （`components/Modal/templates` 里既有的 `Base` 模板 + 全局 `showModal/hideModal`），
 * 这里只负责内容，**不自造弹层框架**。
 */

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";

import Base from "@/renderer/components/Modal/templates/Base";
import Loading from "@/renderer/components/Loading";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import SvgAsset from "@/renderer/components/SvgAsset";
import { RequestStateCode } from "@/common/constant";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import {
    countLikedDuplicates,
    groupLikedDuplicates,
    type ILikedDuplicateGroup,
    type ILikedDuplicateRow,
} from "@renderer/core/like-sync/group-liked-duplicates";
import {
    runLikedDuplicateRemove,
    type LikedDuplicateRemoveMode,
} from "@renderer/core/like-sync/duplicate-actions";
import {
    LIKE_SOURCE_MD,
    resolveLikedSourcePlatform,
} from "@renderer/core/like-sync/liked-source";
import { getLikedSourcePlatformRecord } from "@renderer/core/like-sync/liked-source-record";

import "./index.scss";

/**
 * 弹窗属性。
 */
export interface ILikedDuplicatesDialogProps {
    /**
     * 要清理哪个歌单（默认「我喜欢」）。
     *
     * 入口只挂在「我喜欢」上（见 `Body/index.tsx`），保留参数是为了单测与
     * 万一以后要给「聚合歌单」也开这个入口。
     */
    sheetId?: string;
}

/** 等待二次确认的那一行 */
interface IPendingConfirm {
    /** 条目标识（`platform:id`） */
    key: string;
    /** 语义 */
    mode: LikedDuplicateRemoveMode;
}

/**
 * 行尾的平台图标：**原版 SVG**（`assets/platforms/*.svg`）+ MeloDock 品牌 logo。
 *
 * @param props `platform` = `wy` / … / `md`
 * @returns 图标元素
 */
function RowPlatformBadge(props: { platform: string }) {
    const { platform } = props;

    /* 全部平台（含 MeloDock）统一走 PlatformIcon —— md 在内部用「实色方块 + 白色字形」渲染，
     * 与 wy/tx/kg 的口径一致，不再单独 `<img logo.png>`。无原生图标的平台退化成非空文字兜底。 */
    return <PlatformIcon platform={platform} size={18} />;
}

/**
 * 「清理重复项」小窗。
 *
 * @param props 见 {@link ILikedDuplicatesDialogProps}
 * @returns 弹窗内容
 */
export default function LikedDuplicatesDialog(props: ILikedDuplicatesDialogProps) {
    const { sheetId = defaultSheet.id } = props;
    const { t } = useTranslation();

    /**
     * 实时的歌单详情。
     *
     * ⚠️ 不要改成「父组件传进来的快照」：删歌之后弹窗必须自己跟着变，
     * 而 `useMusicSheet` 订阅的正是删歌 API 会触发的那个回调。
     */
    const [musicSheet, pendingState] = MusicSheet.frontend.useMusicSheet(sheetId);
    const entries = musicSheet?.musicList ?? [];

    /** 分组结果（分组与语言无关：只按 `归一(歌名)|归一(歌手)` 算） */
    const groups = useMemo(() => groupLikedDuplicates(entries), [entries]);

    /** 待确认的那一行（null = 没有） */
    const [pending, setPending] = useState<IPendingConfirm | null>(null);
    /** 正在执行的条目（防连点，禁用按钮） */
    const [busyKey, setBusyKey] = useState<string | null>(null);

    const loading = pendingState !== RequestStateCode.FINISHED && entries.length === 0;
    const duplicateCount = countLikedDuplicates(groups);

    /**
     * 执行一次删除（垃圾桶 / 心）。
     *
     * 成功后**不需要**手工刷新列表：写库 API 内部会 `refetchSheetDetail`，
     * `useMusicSheet` 收到通知后整组重算（见文件头「实时刷新」）。
     *
     * @param row 目标行
     * @param mode 语义
     */
    const confirmRemove = async (row: ILikedDuplicateRow<IMusic.IMusicItem>, mode: LikedDuplicateRemoveMode) => {
        if (busyKey) {
            return;
        }
        setBusyKey(row.key);
        try {
            const result = await runLikedDuplicateRemove(mode, [row.song], sheetId);
            if (result.ok) {
                toast.success(
                    mode === "unfavorite"
                        ? t("like_sync.duplicate_dialog_removed_unfavorite")
                        : t("like_sync.duplicate_dialog_removed_local"),
                );
            } else {
                toast.error(t("like_sync.duplicate_cleanup_failed"));
            }
        } finally {
            setPending(null);
            setBusyKey(null);
        }
    };

    /**
     * 画一行。
     *
     * @param row 行数据
     * @returns 行元素
     */
    const renderRow = (row: ILikedDuplicateRow<IMusic.IMusicItem>) => {
        /** 「这条喜欢实际同步到哪家」：与列表「平台」列同一套纯函数（含同步记录） */
        const platform = resolveLikedSourcePlatform(row.song, {
            readRecord: getLikedSourcePlatformRecord,
        });
        const platformLabel =
            platform === LIKE_SOURCE_MD
                ? "MeloDock"
                : t(`like_sync.platform.${platform}`, { defaultValue: platform });

        const confirming = pending?.key === row.key;
        const busy = busyKey === row.key;

        return (
            <div
                className="liked-duplicates--row"
                key={row.key}
                data-confirming={confirming ? "true" : "false"}
            >
                <span className="liked-duplicates--row-title" title={row.song.title}>
                    {row.song.title || "—"}
                </span>
                <span className="liked-duplicates--row-artist" title={row.song.artist}>
                    {row.song.artist || ""}
                </span>
                {/*
                 * 平台图标紧跟歌名之后（用户要求「歌名后加平台 icon 表示是哪个平台」）。
                 * title 用平台名，图标本身只认原版 SVG，不允许自绘。
                 */}
                <span className="liked-duplicates--row-platform" title={platformLabel}>
                    <RowPlatformBadge platform={platform} />
                </span>

                {confirming ? (
                    <span className="liked-duplicates--confirm">
                        <span className="liked-duplicates--confirm-text">
                            {pending?.mode === "unfavorite"
                                ? t("like_sync.duplicate_dialog_confirm_unfavorite")
                                : t("like_sync.duplicate_dialog_confirm_local")}
                        </span>
                        <button
                            type="button"
                            className="liked-duplicates--confirm-button"
                            data-type="danger"
                            disabled={busy}
                            onClick={() => void confirmRemove(row, pending?.mode ?? "local")}
                        >
                            {t("common.confirm")}
                        </button>
                        <button
                            type="button"
                            className="liked-duplicates--cancel-button"
                            disabled={busy}
                            onClick={() => setPending(null)}
                        >
                            {t("common.cancel")}
                        </button>
                    </span>
                ) : (
                    <span className="liked-duplicates--row-actions">
                        <button
                            type="button"
                            className="liked-duplicates--action"
                            data-type="local"
                            title={t("like_sync.duplicate_dialog_local_only")}
                            aria-label={t("like_sync.duplicate_dialog_local_only")}
                            disabled={Boolean(busyKey)}
                            onClick={() => setPending({ key: row.key, mode: "local" })}
                        >
                            <span className="liked-duplicates--action-icon" aria-hidden="true">
                                {/* 垃圾桶：只删本地（图标走全站唯一的 SvgAsset 表，不自绘） */}
                                <SvgAsset iconName="trash" size={16}></SvgAsset>
                            </span>
                        </button>
                        <button
                            type="button"
                            className="liked-duplicates--action"
                            data-type="unfavorite"
                            title={t("like_sync.duplicate_dialog_unfavorite")}
                            aria-label={t("like_sync.duplicate_dialog_unfavorite")}
                            disabled={Boolean(busyKey)}
                            onClick={() => setPending({ key: row.key, mode: "unfavorite" })}
                        >
                            <span className="liked-duplicates--action-icon" aria-hidden="true">
                                {/* 实心♥️：取消喜欢（含平台同步） */}
                                <SvgAsset iconName="heart" size={16}></SvgAsset>
                            </span>
                        </button>
                    </span>
                )}
            </div>
        );
    };

    /**
     * 画一组。
     *
     * @param group 分组
     * @returns 组元素
     */
    const renderGroup = (group: ILikedDuplicateGroup<IMusic.IMusicItem>) => (
        <div className="liked-duplicates--group" key={group.identityKey}>
            <div className="liked-duplicates--group-header">
                <span className="liked-duplicates--group-title">
                    {t("like_sync.duplicate_dialog_group", { count: group.rows.length })}
                </span>
                {group.platforms.length > 1 ? (
                    <span className="liked-duplicates--group-platforms">
                        {group.platforms
                            .map((platform) =>
                                t(`like_sync.platform.${platform}`, { defaultValue: platform }),
                            )
                            .join(" · ")}
                    </span>
                ) : null}
            </div>
            {group.rows.map(renderRow)}
        </div>
    );

    return (
        <div className="modal--liked-duplicates shadow backdrop-color">
            <Base.Header>{t("like_sync.duplicate_cleanup")}</Base.Header>

            {/**
             * 危险操作提示：必须常驻（用户一眼要知道两个按钮的差别在哪），
             * 不能只在 hover 的 tooltip 里说。
             */}
            <div className="liked-duplicates--hint">{t("like_sync.duplicate_dialog_hint")}</div>

            <div className="liked-duplicates--body">
                {loading ? (
                    <Loading></Loading>
                ) : groups.length === 0 ? (
                    /* 空态：一直保持可用（按钮不隐藏），只是这里如实说「没有重复」 */
                    <div className="liked-duplicates--empty">
                        {t("like_sync.duplicate_dialog_empty")}
                    </div>
                ) : (
                    <>
                        <div className="liked-duplicates--summary">
                            {t("like_sync.duplicate_dialog_summary", {
                                groups: groups.length,
                                count: duplicateCount,
                            })}
                        </div>
                        {groups.map(renderGroup)}
                    </>
                )}
            </div>
        </div>
    );
}