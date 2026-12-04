/**
 * @file artist-view/components/ActionBar/index.tsx
 * @description
 * 页头的操作按钮行：普通模式「播放全部 / 收藏 / 批量管理」，多选模式「全选 / 取消 / 收藏选中 / 下载选中」。
 *
 * 为什么和 `Header` 分开：多选模式要把整行换成另一组按钮，
 * 塞进 `Header` 会让那个组件既管展示又管批量操作的状态，职责糊在一起。
 * 这里只负责渲染，所有状态都由页面（`index.tsx`）持有。
 */

import "./index.scss";

interface IActionBarProps {
    /** 是否处于多选模式 */
    selecting: boolean;
    /** 当前分区可收藏的歌曲数（0 → 「收藏」禁用） */
    collectableCount: number;
    /**
     * 当前分区**已加载**的歌曲数（「播放全部」的目标，0 → 按钮禁用）。
     *
     * 与 `collectableCount` 分开传：收藏前要按 `platform:id` 去重并丢掉没有 id 的条目，
     * 那个数量可能比列表里的行数少 —— 但「播放全部」播的是列表本身，数量必须和用户
     * 看到的一致，否则按钮上写 30 首、实际播 29 首会被当成 bug。
     */
    playableCount: number;
    /** 当前列表总条数（「全选」的目标；专辑分区为 0） */
    totalCount: number;
    /** 已选中的条数 */
    selectedCount: number;
    /** 是否允许进入多选（专辑分区没有歌曲列表，进不去） */
    canSelect: boolean;
    /** 进入多选模式 */
    onEnterSelecting: () => void;
    /** 退出多选模式（同时清空选中） */
    onExitSelecting: () => void;
    /** 全选当前列表 */
    onSelectAll: () => void;
    /** 收藏当前分区已加载的全部歌曲 */
    onCollect: () => void;
    /** 播放当前分区已加载的全部歌曲（替换播放队列） */
    onPlayAll: () => void;
    /** 收藏选中的歌曲 */
    onCollectSelected: () => void;
    /** 下载选中的歌曲 */
    onDownloadSelected: () => void;
}

/**
 * 操作按钮行。
 *
 * @param props 按钮与状态
 * @returns 按钮行
 */
export default function ActionBar(props: IActionBarProps) {
    const {
        selecting,
        collectableCount,
        playableCount,
        totalCount,
        selectedCount,
        canSelect,
        onEnterSelecting,
        onExitSelecting,
        onSelectAll,
        onCollect,
        onPlayAll,
        onCollectSelected,
        onDownloadSelected,
    } = props;

    if (selecting) {
        return (
            <div className="artist-view--actions" role="toolbar" aria-label="批量操作">
                <button
                    type="button"
                    className="artist-view--action"
                    onClick={onSelectAll}
                    disabled={totalCount === 0 || selectedCount === totalCount}
                >
                    全选
                </button>
                <button type="button" className="artist-view--action" onClick={onExitSelecting}>
                    取消
                </button>

                <span className="artist-view--actions-gap" aria-hidden="true"></span>

                <button
                    type="button"
                    className="artist-view--action artist-view--action--primary"
                    onClick={onCollectSelected}
                    disabled={selectedCount === 0}
                >
                    收藏选中{selectedCount > 0 ? `(${selectedCount})` : ""}
                </button>
                <button
                    type="button"
                    className="artist-view--action"
                    onClick={onDownloadSelected}
                    disabled={selectedCount === 0}
                >
                    下载选中{selectedCount > 0 ? `(${selectedCount})` : ""}
                </button>
            </div>
        );
    }

    return (
        <div className="artist-view--actions" role="toolbar" aria-label="歌手操作">
            {/*
             * 「播放全部」放在收藏前面：它是这一页最常用的动作，而收藏是它的下游
             * （先听，喜欢了才收）。禁用条件和「批量管理」对齐（`canSelect`）——
             * 专辑分区没有歌曲列表，两个按钮同时不可用，不会出现「批量管理灰着、
             * 播放全部却亮着」这种自相矛盾的状态。
             */}
            <button
                type="button"
                className="artist-view--action artist-view--action--primary"
                onClick={onPlayAll}
                disabled={!canSelect || playableCount === 0}
                title={
                    !canSelect
                        ? "专辑分区没有歌曲列表"
                        : playableCount === 0
                            ? "当前分区还没有加载出歌曲"
                            : `播放当前分区已加载的 ${playableCount} 首`
                }
            >
                播放全部
            </button>
            {/*
             * 收藏是**次要**动作（描边 + 正文色），让「播放全部」独占绿色主按钮：
             * 两个同级绿按钮会逼着用户每次读一遍字才知道哪个是播放。
             */}
            <button
                type="button"
                className="artist-view--action"
                onClick={onCollect}
                disabled={collectableCount === 0}
                title={
                    collectableCount === 0
                        ? "当前分区还没有可收藏的歌曲"
                        : `把当前分区已加载的 ${collectableCount} 首歌收藏成一个本地歌单`
                }
            >
                收藏
            </button>
            <button
                type="button"
                className="artist-view--action"
                onClick={onEnterSelecting}
                disabled={!canSelect || totalCount === 0}
                title={canSelect ? "批量选择歌曲" : "专辑分区没有歌曲列表"}
            >
                批量管理
            </button>
        </div>
    );
}
