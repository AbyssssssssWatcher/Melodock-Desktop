/**
 * @file components/MusicSheetlikeView/components/BatchUnlikeConfirm/index.tsx
 * @description
 * 「批量取消喜欢」的二次确认弹窗（**三按钮**）。
 *
 * ## 为什么必须二次确认
 *
 * 「我喜欢」里的多选 → 删除是**高危且不可撤销**的操作：
 * 选中「确认取消并同步到平台」时，平台账号里的收藏会一起被取消（写请求是绝对状态，
 * 平台没有「撤销」接口，用户只能重新点♥️）。
 *
 * ## 三个按钮（语义各不相同，调用链见 `../../batch-unlike.ts`）
 *
 * | 按钮 | 视觉 | 实际行为 |
 * | --- | --- | --- |
 * | 确认取消**并同步到平台** | 危险色（红底白字） | `removeMusicFromFavorite` → 本地删除成功后再写平台 |
 * | 确认取消**仅本地生效** | 次级（浅灰底） | `removeMusicFromSheet` → **一个平台请求都不发** |
 * | 取消 | 次级 + 默认焦点 | 什么都不做，Esc 同效 |
 *
 * ## 闸门（> 200 首）**提前**告知
 *
 * 平台写入有既有的「取消方向单批上限 200 首」，超过时既有实现会**整批跳过平台同步**
 * （本地照删）。所以这里在**渲染阶段**就用 `resolveBatchUnlikePlan(count)` 算出结论：
 * - 超限时禁用「并同步到平台」，并显示显式提示（改选「仅本地生效」或分批执行）；
 * - 用户不会出现「点了同步、点了确定，才发现平台根本没变」。
 *
 * ## 交互细节
 *
 * - 默认焦点在「取消」上（打开弹窗直接敲回车不会误删）；
 * - Esc 关闭 = 取消（无副作用）；
 * - 右上角 × 由 `Base.Header` 提供，同样是取消语义（`Base` 只关弹窗，不触发任何回调）。
 */

import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import Base from "@/renderer/components/Modal/templates/Base";
import { resolveBatchUnlikePlan } from "../../batch-unlike";
import type { BatchUnlikeChoice } from "../../batch-unlike";

import "./index.scss";

export interface IBatchUnlikeConfirmProps {
    /** 选中的歌曲数（决定弹窗文案与闸门结论） */
    count: number;
    /**
     * 用户的选择。
     *
     * 由调用方负责**先关弹窗**（`hideModal()`）再执行 —— 弹窗本身不做副作用，
     * 这样「关闭」与「执行」的先后顺序只有一个地方决定。
     */
    onChoose: (choice: BatchUnlikeChoice) => void;
}

/**
 * 批量取消喜欢的二次确认弹窗。
 *
 * @param props 见 {@link IBatchUnlikeConfirmProps}
 * @returns 弹窗内容
 */
export default function BatchUnlikeConfirm(props: IBatchUnlikeConfirmProps) {
    const { count, onChoose } = props;
    const { t } = useTranslation();
    const cancelRef = useRef<HTMLButtonElement>(null);

    /** 闸门结论：超限时平台同步整批跳过（要在点之前告诉用户） */
    const plan = resolveBatchUnlikePlan(count);

    /** 默认焦点落在「取消」：打开弹窗直接回车不会误删 */
    useEffect(() => {
        cancelRef.current?.focus();
    }, []);

    /** Esc = 取消（无副作用）。挂在 document 捕获阶段，避免被列表的快捷键抢走 */
    useEffect(() => {
        const handler = (event: KeyboardEvent) => {
            if (event.key !== "Escape") {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            onChoose("cancel");
        };
        document.addEventListener("keydown", handler, true);
        return () => {
            document.removeEventListener("keydown", handler, true);
        };
    }, [onChoose]);

    return (
        <div className="modal--batch-unlike shadow backdrop-color">
            <Base.Header>
                {t("like_sync.batch_unlike_title", { count: plan.count })}
            </Base.Header>

            <div className="batch-unlike--body">
                <p className="batch-unlike--desc">{t("like_sync.batch_unlike_desc")}</p>

                {/* 两条链路的差异：写清楚「会不会动平台账号」 */}
                <div className="batch-unlike--option" data-kind="sync">
                    <span className="batch-unlike--option-title">
                        {t("like_sync.batch_unlike_sync_option")}
                    </span>
                    <span className="batch-unlike--option-desc">
                        {t("like_sync.batch_unlike_sync_hint")}
                    </span>
                </div>
                <div className="batch-unlike--option" data-kind="local">
                    <span className="batch-unlike--option-title">
                        {t("like_sync.batch_unlike_local_option")}
                    </span>
                    <span className="batch-unlike--option-desc">
                        {t("like_sync.batch_unlike_local_hint")}
                    </span>
                </div>

                {plan.overLimit ? (
                    <p className="batch-unlike--warning" role="alert">
                        {t("like_sync.batch_unlike_over_limit", {
                            count: plan.count,
                            limit: plan.limit,
                        })}
                    </p>
                ) : null}
            </div>

            <div className="batch-unlike--footer">
                <button
                    ref={cancelRef}
                    type="button"
                    className="batch-unlike--btn batch-unlike--btn-cancel"
                    autoFocus
                    onClick={() => onChoose("cancel")}
                >
                    {t("common.cancel")}
                </button>
                <button
                    type="button"
                    className="batch-unlike--btn batch-unlike--btn-local"
                    onClick={() => onChoose("local")}
                >
                    {t("like_sync.batch_unlike_local_button")}
                </button>
                <button
                    type="button"
                    className="batch-unlike--btn batch-unlike--btn-sync"
                    /**
                     * 超限时禁用：平台同步会被既有闸门整批跳过，
                     * 不能让它看起来「点了就同步了」。
                     */
                    disabled={plan.overLimit}
                    title={
                        plan.overLimit
                            ? t("like_sync.batch_unlike_over_limit_hint", {
                                  limit: plan.limit,
                              })
                            : t("like_sync.batch_unlike_sync_hint")
                    }
                    onClick={() => onChoose("sync")}
                >
                    {t("like_sync.batch_unlike_sync_button")}
                </button>
            </div>
        </div>
    );
}