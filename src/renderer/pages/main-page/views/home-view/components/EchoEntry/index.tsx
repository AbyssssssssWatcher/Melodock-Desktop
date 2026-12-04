/**
 * @file home-view/components/EchoEntry/index.tsx
 * @description 首页的「回响」入口（T45）。
 *
 * 一块和首页其它卡片同一套主题变量的横幅（浅 / 深色、主题色都跟随）：
 * 左边是入口标题，右边是本月三个数字，点击进 `/main/echo`。
 * 数据取当前月报告（与回响页共用同一份缓存），
 * 取不到就只显示入口本身 —— **首页不该因为统计失败而报错或变慢**。
 */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import SvgAsset from "@/renderer/components/SvgAsset";
import { EchoReport } from "@renderer/core/echo/report-singleton";
import { humanDuration } from "@renderer/core/echo/narrative";
import { toCoverUrl } from "@/renderer/pages/main-page/views/echo-view/utils/cover";
import EchoCollage from "../EchoCollage";
import "./index.scss";

/** 摘要（只留首页要用的字段） */
interface IEchoSummary {
    period: string;
    playCount: number;
    uniqueSongCount: number;
    durationText: string;
    /** 前三首歌的封面：有数据时用来铺满入口卡背景 */
    covers: string[];
}

/**
 * 期间标识 → "2026 年 11 月"。
 *
 * @param period "2026-11"
 * @returns 人类可读的期间
 */
function periodLabel(period: string): string {
    const [year, month] = period.split("-");
    return month ? `${year} 年 ${Number(month)} 月` : `${year} 年`;
}

/**
 * 首页回响入口。
 */
export default function EchoEntry() {
    const navigate = useNavigate();
    const [summary, setSummary] = useState<IEchoSummary | null>(null);

    useEffect(() => {
        let alive = true;
        EchoReport.getEchoReport("MONTH")
            .then((stats) => {
                if (!alive || stats.playCount === 0) {
                    return;
                }
                setSummary({
                    period: stats.period,
                    playCount: stats.playCount,
                    uniqueSongCount: stats.uniqueSongCount,
                    durationText: humanDuration(stats.totalPlayedSec * 1000),
                    covers: stats.topSongs
                        .slice(0, 3)
                        .map((song) => toCoverUrl(song.artwork))
                        .filter((cover): cover is string => Boolean(cover)),
                });
            })
            .catch(() => {
                // 统计只是锦上添花：失败就安静地退化成纯入口
            });
        return () => {
            alive = false;
        };
    }, []);

    return (
        <button
            type="button"
            className="echo-entry"
            data-has-covers={Boolean(summary?.covers.length)}
            onClick={() => navigate("/main/echo")}
        >
            {/* 常听前三首封面拼贴（与首页平台选择器共用同一个背景层组件） */}
            <EchoCollage covers={summary?.covers ?? []} />
            <span className="echo-entry__glow" aria-hidden="true" />
            <span className="echo-entry__grain" aria-hidden="true" />
            <span className="echo-entry__main">
                <span className="echo-entry__eyebrow">
                    <SvgAsset iconName="dashboard-speed" size={12} />
                    {summary ? `${periodLabel(summary.period)} · 听歌报告` : "听歌报告"}
                </span>
                <span className="echo-entry__title">回响</span>
                <span className="echo-entry__desc">
                    {summary
                        ? `累计 ${summary.durationText} · ${summary.playCount} 次播放 · ${summary.uniqueSongCount} 首歌`
                        : "把这个月听过的歌，变成一条看得见的时间线"}
                </span>
            </span>
            <span className="echo-entry__side">
                <span className="echo-entry__cta">
                    查看回响
                    <SvgAsset iconName="chevron-right" size={12} />
                </span>
            </span>
        </button>
    );
}
