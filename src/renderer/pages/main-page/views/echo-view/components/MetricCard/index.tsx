/**
 * @file echo-view/components/MetricCard/index.tsx
 * @description 单个指标卡（T45）：标签 + 大数字 + 可选副文案 / 图标。
 *
 * `value === null` 时显示「—」——**不是 0、不是 0%**（除数为 0 的口径，T44 的延伸）。
 */
import SvgAsset, { type SvgAssetIconNames } from "@/renderer/components/SvgAsset";

interface IMetricCardProps {
    /** 标签 */
    label: string;
    /** 主值（null = 「—」） */
    value: string | number | null;
    /** 副文案 */
    hint?: string | null;
    /** 强调色卡片 */
    accent?: boolean;
    /** 左上角图标 */
    icon?: SvgAssetIconNames;
    /** 主值的视觉等级：`lg` 用于歌名这类长文本 */
    size?: "md" | "lg";
    /** 额外的类名（布局用） */
    className?: string;
}

/**
 * 指标卡。
 *
 * @param props 属性
 */
export default function MetricCard(props: IMetricCardProps) {
    const { label, value, hint, accent, icon, size = "md", className } = props;
    const display = value === null || value === undefined || value === "" ? "—" : value;

    return (
        <div
            className={`echo-metric${className ? ` ${className}` : ""}`}
            data-accent={Boolean(accent)}
            data-size={size}
        >
            <div className="echo-metric__head">
                <span className="echo-metric__label">{label}</span>
                {icon ? (
                    <span className="echo-metric__icon" aria-hidden="true">
                        <SvgAsset iconName={icon} size={14} />
                    </span>
                ) : null}
            </div>
            <div className="echo-metric__value" title={typeof display === "string" ? display : undefined}>
                {display}
            </div>
            {hint ? <div className="echo-metric__hint">{hint}</div> : null}
        </div>
    );
}
