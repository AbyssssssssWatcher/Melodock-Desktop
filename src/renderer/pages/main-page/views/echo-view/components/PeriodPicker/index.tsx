/**
 * @file echo-view/components/PeriodPicker/index.tsx
 * @description 年月选择器（替换原生 `<select>`）。
 *
 * 原生下拉在深色主题下样式不可控、也没有「翻年份」的手感。这里做成两列滚轮：
 * 左列 2026–2099 年，右列 1–12 月；两列都可以用滚轮直接滚，选中项自动居中，
 * 上下用渐隐遮罩收边，颜色全部取自主题变量。
 *
 * - 「月」范围：选年不关面板，接着选月才提交并收起；
 * - 「年」范围：只有年列，点中即提交；
 * - 未来月份没有数据，置灰且不可点。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import SvgAsset from "@/renderer/components/SvgAsset";

/** 可选年份下限（产品要求从这里开始） */
const MIN_YEAR = 2026;
/** 可选年份上限 */
const MAX_YEAR = 2099;

interface IPeriodPickerProps {
    /** 当前范围（决定是否需要月份列） */
    range: "MONTH" | "YEAR";
    /** 当前期间："2026-11" | "2026" */
    period: string;
    /** 切期间 */
    onPeriodChange: (period: string) => void;
}

/**
 * 把选中的行滚到列中间。
 *
 * @param container 列容器
 */
function centerSelected(container: HTMLDivElement | null): void {
    if (!container) {
        return;
    }
    const selected = container.querySelector<HTMLElement>('[data-selected="true"]');
    if (!selected) {
        return;
    }
    container.scrollTop = selected.offsetTop - container.clientHeight / 2 + selected.offsetHeight / 2;
}

/**
 * 补零。
 *
 * @param value 数字
 * @returns 两位字符串
 */
function pad2(value: number): string {
    return value < 10 ? `0${value}` : `${value}`;
}

/**
 * 年月选择器。
 *
 * @param props 属性
 */
export default function PeriodPicker(props: IPeriodPickerProps) {
    const { range, period, onPeriodChange } = props;
    const withMonth = range === "MONTH";

    const now = useMemo(() => new Date(), []);
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    const selectedYear = Number(period.slice(0, 4)) || currentYear;
    const selectedMonth = withMonth ? Number(period.slice(5, 7)) || currentMonth : currentMonth;

    const [open, setOpen] = useState(false);
    const [draftYear, setDraftYear] = useState(selectedYear);
    const [draftMonth, setDraftMonth] = useState(selectedMonth);

    const rootRef = useRef<HTMLDivElement>(null);
    const yearColRef = useRef<HTMLDivElement>(null);
    const monthColRef = useRef<HTMLDivElement>(null);

    const years = useMemo(() => {
        const list: number[] = [];
        for (let year = MIN_YEAR; year <= MAX_YEAR; year += 1) {
            list.push(year);
        }
        // 选中项一定在列表里（历史数据可能早于 2026）
        if (!list.includes(selectedYear)) {
            list.push(selectedYear);
            list.sort((left, right) => left - right);
        }
        return list;
    }, [selectedYear]);

    // 打开时同步草稿并让选中项滚到中间
    useEffect(() => {
        if (!open) {
            return;
        }
        setDraftYear(selectedYear);
        setDraftMonth(selectedMonth);
        requestAnimationFrame(() => {
            centerSelected(yearColRef.current);
            centerSelected(monthColRef.current);
        });
    }, [open, selectedYear, selectedMonth]);

    // 点外部 / Esc 关闭
    useEffect(() => {
        if (!open) {
            return;
        }
        const onPointerDown = (event: MouseEvent): void => {
            if (!rootRef.current?.contains(event.target as Node)) {
                setOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                setOpen(false);
            }
        };
        document.addEventListener("mousedown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("mousedown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, [open]);

    /**
     * 某月是否可选（未来月份没有数据）。
     *
     * @param year 年
     * @param month 月
     * @returns 是否可选
     */
    const isMonthAvailable = (year: number, month: number): boolean =>
        year < currentYear || (year === currentYear && month <= currentMonth);

    /**
     * 提交年份。
     *
     * @param year 年
     */
    const commitYear = (year: number): void => {
        setDraftYear(year);
        if (!withMonth) {
            onPeriodChange(`${year}`);
            setOpen(false);
            return;
        }
        // 切到未来年 / 当年时，月份不能停在未来
        const month = isMonthAvailable(year, draftMonth) ? draftMonth : currentMonth;
        setDraftMonth(month);
        onPeriodChange(`${year}-${pad2(month)}`);
    };

    /**
     * 提交月份。
     *
     * @param month 月
     */
    const commitMonth = (month: number): void => {
        setDraftMonth(month);
        onPeriodChange(`${draftYear}-${pad2(month)}`);
        setOpen(false);
    };

    const triggerText = withMonth ? `${draftYear} 年 ${draftMonth} 月` : `${draftYear} 年`;

    return (
        <div className="echo-period" ref={rootRef}>
            <button
                type="button"
                className="echo-period__trigger"
                data-open={open}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen((prev) => !prev)}
            >
                <SvgAsset iconName="clock" size={13} />
                <span className="echo-period__text">
                    {withMonth ? `${selectedYear} 年 ${selectedMonth} 月` : `${selectedYear} 年`}
                </span>
                <SvgAsset iconName="chevron-down" size={12} />
            </button>

            {open ? (
                <div className="echo-period__panel" role="dialog" aria-label="选择统计年月">
                    <div className="echo-period__caption">
                        <span>{withMonth ? "选择年月" : "选择年份"}</span>
                        <span className="echo-period__preview">{triggerText}</span>
                    </div>
                    <div className="echo-period__body">
                        <div className="echo-period__column" ref={yearColRef} data-role="year">
                            {years.map((year) => (
                                <button
                                    key={year}
                                    type="button"
                                    className="echo-period__option"
                                    data-selected={year === draftYear}
                                    onClick={() => commitYear(year)}
                                >
                                    {year}
                                    <em>年</em>
                                </button>
                            ))}
                        </div>
                        {withMonth ? (
                            <div className="echo-period__column" ref={monthColRef} data-role="month">
                                {Array.from({ length: 12 }, (_, index) => index + 1).map((month) => {
                                    const disabled = !isMonthAvailable(draftYear, month);
                                    return (
                                        <button
                                            key={month}
                                            type="button"
                                            className="echo-period__option"
                                            data-selected={month === draftMonth}
                                            disabled={disabled}
                                            onClick={() => commitMonth(month)}
                                        >
                                            {month}
                                            <em>月</em>
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
