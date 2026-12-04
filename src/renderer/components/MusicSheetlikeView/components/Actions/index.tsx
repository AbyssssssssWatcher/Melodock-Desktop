import SvgAsset from "@/renderer/components/SvgAsset";
import { useTranslation } from "react-i18next";

/**
 * 歌单页的操作按钮组。
 *
 * 位置由外层决定：
 * - 普通模式：塞进 `Header` 的右侧信息栏，贴着封面底边；
 * - 批量模式：Header 收起，这组按钮单独出现在列表顶部。
 *
 * 视觉：胶囊形，常态是浅灰底，鼠标悬停才显示主题色。
 */
export interface ISheetActionsProps {
    selecting: boolean;
    count: number;
    disabled: boolean;
    /**
     * 是否允许删除歌曲（批量删除按钮）。
     *
     * 只有「本地歌单」这类内容归用户所有的歌单能删；订阅 / 聚合歌单的内容以远端为准。
     *
     * ⚠️ 这个开关**只管删除**，不再兼任「只读」：
     * 「批量」入口对所有歌单恒开 —— 批量播放 / 批量添加 / 批量下载对任何歌单都成立，
     * 曾经用一个 `readOnly` 把它们一起藏掉，等于误伤功能。
     */
    canRemove?: boolean;
    /** 打开歌单编辑弹窗（改名 / 简介 / 聚合订阅源）；不传则不渲染「编辑」 */
    onEdit?: () => void;
    onPlayAll: () => void;
    onShuffle: () => void;
    onEnterBatch: () => void;
    onBatchPlay: () => void;
    onBatchAdd: () => void;
    onBatchDownload: () => void;
    onBatchRemove: () => void;
    /**
     * 「我喜欢」专属按钮（拉取各平台账号的「我喜欢」并合并进本地）。
     *
     * 只在 `musicSheet.id === defaultSheet.id` 时由上层传入；其它歌单传 `undefined`
     * 就完全不渲染。之所以做成「传入节点」而不是加一堆布尔开关：
     * 这个按钮自带忙碌态 / 结果摘要 / 失败提示，逻辑都在
     * `components/LikedMerge` 里，这里只负责摆位置。
     */
    favoriteAction?: React.ReactNode;
    /** 额外的自定义按钮（部分页面会传进来） */
    extra?: React.ReactNode;
}

export default function SheetActions(props: ISheetActionsProps) {
    const {
        selecting,
        count,
        disabled,
        canRemove = true,
        onEdit,
        onPlayAll,
        onShuffle,
        onEnterBatch,
        onBatchPlay,
        onBatchAdd,
        onBatchDownload,
        onBatchRemove,
        favoriteAction,
        extra,
    } = props;
    const { t } = useTranslation();

    /** 批量模式下要有选中项才能点 */
    const batchDisabled = count === 0;

    return (
        <div className="sheet-actions">
            {selecting ? (
                <>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={batchDisabled}
                        onClick={onBatchPlay}
                    >
                        <SvgAsset iconName="play"></SvgAsset>
                        <span>播放</span>
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={batchDisabled}
                        onClick={onBatchAdd}
                    >
                        <SvgAsset iconName="plus"></SvgAsset>
                        <span>添加</span>
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={batchDisabled}
                        onClick={onBatchDownload}
                    >
                        <SvgAsset iconName="array-download-tray"></SvgAsset>
                        <span>下载</span>
                    </div>
                    {canRemove ? (
                        <div
                            role="button"
                            data-type="dangerButton"
                            data-disabled={batchDisabled}
                            onClick={onBatchRemove}
                        >
                            <SvgAsset iconName="trash"></SvgAsset>
                            <span>删除</span>
                        </div>
                    ) : null}
                </>
            ) : (
                <>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={disabled}
                        title={t("music_sheet_like_view.play_all")}
                        onClick={onPlayAll}
                    >
                        <SvgAsset iconName="play"></SvgAsset>
                        <span>{t("music_sheet_like_view.play_all")}</span>
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={disabled}
                        title={"随机播放"}
                        onClick={onShuffle}
                    >
                        <SvgAsset iconName="shuffle"></SvgAsset>
                        <span>随机播放</span>
                    </div>
                    {/**
                     * 这里**不再有「下载全部」按钮**（用户裁决）。
                     *
                     * 原先是「一键把整张歌单全下」，点了就立刻开跑、没有任何确认，
                     * 几百首的列表会瞬间把带宽和磁盘占满。现在统一走旁边的「批量」：
                     * 勾选要下的歌 → 「下载」。批量分支里的 `onBatchDownload` 就是入口。
                     */}
                    {/**
                     * 「批量」恒开：批量播放 / 添加 / 下载对任何歌单都有效。
                     * 只有批量「删除」按 `canRemove` 控制（见上面的批量分支）。
                     */}
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={disabled}
                        title={"批量操作"}
                        onClick={onEnterBatch}
                    >
                        <SvgAsset iconName="check-circle"></SvgAsset>
                        <span>批量</span>
                    </div>
                    {onEdit ? (
                        <div
                            role="button"
                            data-type="normalButton"
                            title="编辑歌单名称、简介或订阅源"
                            onClick={onEdit}
                        >
                            <SvgAsset iconName="pencil-square"></SvgAsset>
                            <span>编辑</span>
                        </div>
                    ) : null}
                    {/**
                     * 「我喜欢」专属按钮放最后（紧邻页面的自定义按钮）：
                     * 前四个（播放全部 / 随机 / 批量 / 编辑）是所有歌单的通用动作，
                     * 这个只对「我喜欢」有意义，混在中间会让其它歌单的按钮位置也变。
                     */}
                    {favoriteAction}
                </>
            )}
            {extra}
        </div>
    );
}
