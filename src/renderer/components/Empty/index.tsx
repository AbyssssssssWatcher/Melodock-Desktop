import { CSSProperties } from "react";
import "./index.scss";
import { useTranslation } from "react-i18next";

interface IEmptyProps {
    style?: CSSProperties;
    /**
     * 自定义空态文案。
     *
     * 不传时用通用的「什么都没有呀~~~」。给队列、搜索这类**有明确语境**的地方
     * 传一句具体的提示，比通用文案有用的多（用户至少知道下一步该做什么）。
     */
    hint?: string;
}

export default function Empty(props: IEmptyProps) {
    const { style, hint } = props;
    const { t } = useTranslation();

    return (
        <div className="components--empty-container" style={style}>
            {hint || t("empty.hint_empty")}
        </div>
    );
}
