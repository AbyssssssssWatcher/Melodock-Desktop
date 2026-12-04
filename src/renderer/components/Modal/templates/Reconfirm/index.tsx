import { useTranslation } from "react-i18next";
import { hideModal } from "../..";
import Base from "../Base";
import "./index.scss";
import { useEffect, useRef, type ReactNode } from "react";

interface IReconfirmProps {
    title: string;
    content: ReactNode;
    onConfirm?: () => void;
    onCancel?: () => void;
    /**
     * **任何关闭路径**（右上角 ×、遮罩、Esc、代码里 `hideModal()`、换模板 / 卸载）的回调。
     *
     * ⚠️ 取消 / 确认最终也会导致组件卸载，所以这个回调一定会和 `onCancel` / `onConfirm`
     * 有重叠 —— 调用方必须用「只结算一次」的 guard（`settled`）包住。
     */
    onClose?: () => void;
}

export default function Reconfirm(props: IReconfirmProps) {
    const { title, content, onConfirm, onCancel, onClose } = props;
    const { t } = useTranslation();

    /**
     * 用 ref 保存最新回调：卸载清理只依赖 `[]`，不能因为父组件每次渲染传入新函数
     * 就提前执行 cleanup（那会在弹窗还开着时误报「关闭」）。
     */
    const onCloseRef = useRef(onClose);
    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    /**
     * 兜住**所有**关闭路径。
     *
     * 右上角 × 只调 `hideModal()`、不经过 `onCancel`（这是 P1 卡死的根因）；
     * 目前 Reconfirm 的遮罩点击不会关闭、也没有 Esc 监听，但将来若加上，
     * 它们最终同样会让本组件卸载 —— 这里统一按「关闭」处理。
     */
    useEffect(() => {
        return () => {
            onCloseRef.current?.();
        };
    }, []);

    return (
        <Base withBlur={false}>
            <div className="modal--reconfirm shadow backdrop-color">
                <Base.Header>{title}</Base.Header>
                <div className="content-container">{content}</div>
                <div className="opeartion-area">
                    <div
                        role="button"
                        data-type="normalButton"
                        onClick={() => {
                            onCancel?.();
                            hideModal();
                        }}
                    >
                        {t("common.cancel")}
                    </div>
                    <div
                        role="button"
                        data-type="dangerButton"
                        data-fill={true}
                        onClick={onConfirm}
                    >
                        {t("common.confirm")}
                    </div>
                </div>
            </div>
        </Base>
    );
}
