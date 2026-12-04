/**
 * @file echo-view/components/CompletionRing/index.tsx
 * @description 完播率环形图（纯 SVG，T45；**不引图表库**）。
 *
 * 除数为 0 时 `rate === null`，环留空、中心显示「—」。
 */
import type { CSSProperties } from "react";

interface ICompletionRingProps {
    /** 完播率（0~1，null = 无数据） */
    rate: number | null;
    /** 环中心下方的说明 */
    label?: string;
    /** 直径（px） */
    size?: number;
}

/** 环的描边宽度占直径的比例 */
const STROKE_RATIO = 0.075;

/**
 * 完播率环。
 *
 * @param props 属性
 */
export default function CompletionRing(props: ICompletionRingProps) {
    const { rate, label = "完播率", size = 148 } = props;
    const stroke = Math.max(6, Math.round(size * STROKE_RATIO));
    const radius = (size - stroke) / 2;
    const circumference = 2 * Math.PI * radius;
    const ratio = rate === null ? 0 : Math.max(0, Math.min(1, rate));
    const offset = circumference * (1 - ratio);

    return (
        <div className="echo-ring" style={{ width: size, height: size }}>
            <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${label} ${rate === null ? "无数据" : `${Math.round(ratio * 100)}%`}`}>
                <circle
                    className="echo-ring__track"
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    strokeWidth={stroke}
                    fill="none"
                />
                <circle
                    className="echo-ring__value"
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    strokeWidth={stroke}
                    fill="none"
                    stroke="var(--primaryColor)"
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={offset}
                    transform={`rotate(-90 ${size / 2} ${size / 2})`}
                    style={{ "--echo-ring-circ": `${circumference}` } as CSSProperties}
                />
            </svg>
            <div className="echo-ring__center">
                <span className="echo-ring__number">
                    {rate === null ? "—" : `${Math.round(ratio * 100)}`}
                    {rate === null ? null : <span className="echo-ring__percent">%</span>}
                </span>
                <span className="echo-ring__label">{label}</span>
            </div>
        </div>
    );
}
