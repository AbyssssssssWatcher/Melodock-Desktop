/**
 * @file echo-view/components/RangeSwitcher/index.tsx
 * @description 期间选择（年月滚轮）+ 月 / 年 / 全部 三档范围切换（T45）。
 *
 * 布局按需求调整过：**年月选择在左、范围切换在最右**，
 * 这样右上角最后落到「月 / 年 / 全部」，视觉重心贴住页面右缘。
 *
 * 期间不再用原生 `<select>`：原生下拉在深色主题下样式不可控，
 * 换成 `PeriodPicker` 的两列滚轮（滚轮可滚、选中项自动居中）。
 */
import PeriodPicker from "../PeriodPicker";

interface IRangeSwitcherProps {
    /** 当前范围 */
    range: IEcho.EchoRange;
    /** 切范围 */
    onRangeChange: (range: IEcho.EchoRange) => void;
    /** 可选期间（新的在前，保留给调用方做数据校验） */
    periods: string[];
    /** 当前期间 */
    period: string;
    /** 切期间 */
    onPeriodChange: (period: string) => void;
}

/** 范围按钮文案 */
const RANGE_LABELS: Array<{ value: IEcho.EchoRange; label: string }> = [
    { value: "MONTH", label: "月" },
    { value: "YEAR", label: "年" },
    { value: "ALL", label: "全部" },
];

/**
 * 期间标识 → 展示文案。
 *
 * @param period "2026-11" | "2026" | "ALL"
 * @returns 人类可读的期间
 */
export function formatPeriod(period: string): string {
    if (period === "ALL") {
        return "全部时间";
    }
    if (/^\d{4}-\d{2}$/.test(period)) {
        const [year, month] = period.split("-");
        return `${year} 年 ${Number(month)} 月`;
    }
    return `${period} 年`;
}

/**
 * 范围切换。
 *
 * @param props 属性
 */
export default function RangeSwitcher(props: IRangeSwitcherProps) {
    const { range, onRangeChange, periods, period, onPeriodChange } = props;
    void periods;

    return (
        <div className="echo-range">
            {range !== "ALL" ? (
                <PeriodPicker range={range} period={period} onPeriodChange={onPeriodChange} />
            ) : null}
            <div className="echo-range__tabs" role="tablist" aria-label="统计范围">
                {RANGE_LABELS.map((item) => (
                    <button
                        key={item.value}
                        type="button"
                        role="tab"
                        aria-selected={range === item.value}
                        className="echo-range__tab"
                        data-active={range === item.value}
                        onClick={() => onRangeChange(item.value)}
                    >
                        {item.label}
                    </button>
                ))}
            </div>
        </div>
    );
}
