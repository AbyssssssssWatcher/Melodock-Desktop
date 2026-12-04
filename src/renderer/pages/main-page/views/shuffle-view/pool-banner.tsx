/**
 * @file pages/main-page/views/shuffle-view/pool-banner.tsx
 * @description
 * 刷歌页顶部的**降级提示条**：候选池数据库打不开时出现，提供「重建索引」。
 *
 * ## 为什么要有它
 *
 * 1.1.5 真机上 `melodock-shuffle-pool` 打不开，用户只看到一句
 * `加载刷歌队列失败：UnknownError Internal error opening backing store…`，
 * 然后什么也做不了 —— 既不知道数据没落盘，也没有任何修复入口。
 *
 * 现在：库打不开 → 自动降级到内存版（刷歌照常能跑）→ 这条提示条告诉用户
 * 「现在是临时模式」，并给一个按钮把库删掉重建（池子是派生数据，删了只是重爬）。
 *
 * ## 文案原则
 *
 * - **不出现英文异常名**（`UnknownError` / `backing store` 一律不进 UI）；
 * - 一句话说清「现在能做什么」+「怎么彻底恢复」；
 * - 重建中按钮显示「重建中…」并禁用：`deleteDatabase` + `open` 在机械盘上
 *   可能要几百毫秒，连点会堆积多次删库请求。
 *
 * ## 位置与层级
 *
 * `position: absolute` + 画布坐标（`u()`），z-index **6**：盖住封面与歌词，
 * 但在顶栏（5）之上 —— 提示条出现时通常队列是空的，顶栏的三颗按钮仍然要能点。
 * 菜单遮罩（40/41）照旧在它上面。
 */

import { useCallback, useState } from "react";
import { poolStoreStatusStore } from "@renderer/core/shuffle-pool";
import { rebuildShuffleIndex } from "./controller";

/**
 * 降级提示条（库正常时**不渲染任何东西**，不影响正常布局）。
 */
export default function PoolDegradedBanner(): JSX.Element | null {
    const status = poolStoreStatusStore.useValue();
    /** 本组件自己的点击闸门（`status.rebuilding` 是容器侧的，两者取或） */
    const [busy, setBusy] = useState(false);

    const degraded = status.degraded === true;
    const rebuilding = busy || status.rebuilding === true;

    const handleRebuild = useCallback(async () => {
        if (busy) {
            return;
        }
        setBusy(true);
        try {
            await rebuildShuffleIndex();
        } finally {
            setBusy(false);
        }
    }, [busy]);

    if (!degraded) {
        return null;
    }

    return (
        <div className="shuffle-view--pool-alert" role="status">
            <span className="shuffle-view--pool-alert-text">
                本地索引暂时打不开，已临时用内存模式运行（如持续出现请完全退出应用后重开）
            </span>
            <button
                type="button"
                className="shuffle-view--pool-alert-btn"
                disabled={rebuilding}
                title="删除并重建刷歌缓存（不会动你的收藏与歌单）"
                onClick={() => void handleRebuild()}
            >
                {rebuilding ? "重建中…" : "重建索引"}
            </button>
        </div>
    );
}
