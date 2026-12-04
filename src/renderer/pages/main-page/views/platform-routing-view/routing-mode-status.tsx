/**
 * @file renderer/pages/main-page/views/platform-routing-view/routing-mode-status.tsx
 * @description
 * 平台路由的**单一排序状态 chip**（UI V2 W2，二级页 / 三级页共用）。
 *
 * 背景：旧实现同时提供「自动·按成功率」「自动·按平均延迟」「手动·恢复自动」
 * 三个按钮，外加一整段说明文案。UI V2 收口为**一种自动模式**后，页面上只需要
 * 回答一个问题：「当前是自动还是手动，怎么切回去？」
 *
 * 因此本组件只有一个 chip：
 * - **自动**：静态 `span`（`role="status"` + `aria-live`），不可点、不写盘；
 * - **手动**：同位置的 `button`，primary 描边高亮，点击即「恢复自动」——
 *   只改 `mode`，**不清空 `manualOrder`**（用户再拖一次仍能回到原来的相对位置）；
 * - 保存中：`disabled`，保留原状态文案，避免「点了没反应」。
 *
 * 展示顺序与引擎取址顺序解耦，自动模式下拖动才是进入手动的唯一入口。
 */

import { useTranslation } from "react-i18next";
import type { RoutingMode } from "@shared/source-routing/rank";
import { modeStatusKey } from "./routing-model";
import "./platform-routing.scss";

export interface IRoutingModeStatusProps {
    /** 当前排序模式（`manual` = 手动；其余含 legacy `auto_latency` 都当自动） */
    mode: RoutingMode | null | undefined;
    /** 是否有写盘请求在进行中（手动 chip 置灰） */
    saving?: boolean;
    /** 手动模式下点击 chip：恢复自动（只改 mode，保留 manualOrder） */
    onRestoreAuto?: () => void;
    /** 只用于测试 / 样式钩子，区分「平台顺序」与「源顺序」两个 chip */
    scope?: "platform" | "source";
}

export default function RoutingModeStatus(props: IRoutingModeStatusProps) {
    const { mode, saving = false, onRestoreAuto, scope = "platform" } = props;
    const { t } = useTranslation();

    if (mode === "manual") {
        return (
            <button
                type="button"
                className="platform-routing--mode-btn is-active is-manual"
                data-routing-mode="manual"
                data-routing-scope={scope}
                title={t("source_manager.routing_restore_auto_hint")}
                disabled={saving}
                onClick={() => onRestoreAuto?.()}
            >
                {t(modeStatusKey(mode))}
            </button>
        );
    }

    return (
        <span
            className="platform-routing--mode-btn is-active is-auto"
            data-routing-mode="auto"
            data-routing-scope={scope}
            aria-live="polite"
            aria-disabled="true"
            title={t("source_manager.routing_sort_note")}
            style={{ cursor: "default" }}
        >
            {t(modeStatusKey(mode))}
        </span>
    );
}