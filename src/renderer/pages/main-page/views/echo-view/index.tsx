/**
 * @file echo-view/index.tsx
 * @description
 * 「回响」页（T45）：把 T44 的 17 项指标 + 15 条文案变成一份可读的月度报告。
 *
 * ## 视觉
 * 参照无界音乐的「月度回响」：一张大号 Hero 打头，下面按章节铺开数据。
 * 配色**全部**走 MeloDock 的主题变量（`--primaryColor / --cardHover / --surfaceBg / --dividerColor`），
 * 浅色、深色、用户自选的主题色都会同步生效，没有任何固定深色的大底。
 *
 * ## 纪律
 * - **断网可完整渲染**：除封面/头像图片外不发任何请求（报告数据 100% 本地）；
 * - **请求参数永远合法**：`range` 与 `period` 必须匹配，切范围那一帧不能用旧期间去查询；
 * - **除数为 0 显示「—」**：`MetricCard` 与文案函数都返回 `null` → 渲染「—」；
 * - 图表全部是手写 SVG，不引图表库（见 `__tests__/echo-offline.test.ts`）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import SvgAsset from "@/renderer/components/SvgAsset";
import CoverImage from "./components/CoverImage";
import {
    buildAlbumPath,
    buildArtistPath,
    resolveArtist,
    splitArtistDisplayNames,
} from "@renderer/core/artist";
import trackPlayer from "@renderer/core/track-player";
import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import { EchoReport } from "@renderer/core/echo/report-singleton";
import {
    artistsText,
    compareText,
    completionText,
    daysText,
    discoveryText,
    focusText,
    gapText,
    humanDuration,
    loopText,
    newFavText,
    nightText,
    peakHourText,
    periodDayCount,
    sessionText,
    skipText,
    streakText,
    totalText,
    type INarrativeData,
} from "@renderer/core/echo/narrative";
import SectionHeader from "./components/SectionHeader";
import RangeSwitcher, { formatPeriod } from "./components/RangeSwitcher";
import MetricCard from "./components/MetricCard";
import HourBars from "./components/HourBars";
import DayHeatmap from "./components/DayHeatmap";
import CompletionRing from "./components/CompletionRing";
import TopSongsStage from "./components/TopSongsStage";
import RankList, { type IRankListItem } from "./components/RankList";
import { toCoverUrl } from "./utils/cover";
import { usePageStateMemory } from "@renderer/core/navigation/navigation-hierarchy";
import "./index.scss";

/** 范围 → 报告的口头称呼 */
const RANGE_CAPTION: Record<IEcho.EchoRange, string> = {
    MONTH: "月度回响",
    YEAR: "年度回响",
    ALL: "全部回响",
};

/**
 * 秒 → Hero 里的大数字。
 *
 * 有小时就只给「小时 + 分钟」（再往下精度没有意义），不足一小时给分钟。
 *
 * @param sec 秒
 * @returns 数字与单位序列
 */
function durationParts(sec: number): Array<{ value: string; unit: string }> {
    const total = Math.max(0, Math.round(sec));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) {
        return [
            { value: String(hours), unit: "小时" },
            { value: String(minutes), unit: "分" },
        ];
    }
    if (minutes > 0) {
        return [{ value: String(minutes), unit: "分钟" }];
    }
    return [{ value: String(total), unit: "秒" }];
}

/**
 * 占比文案。
 *
 * @param count 次数
 * @param total 总次数
 * @returns "占 12%"；除数为 0 返回 undefined
 */
function ratioText(count: number, total: number): string | undefined {
    if (total <= 0) {
        return undefined;
    }
    return `占 ${Math.round((count / total) * 100)}%`;
}

/** 解析歌手照片的条数上限：Top1 + 九宫格一共 10 位 */
const ARTIST_AVATAR_LIMIT = 10;
/** 每批并发的歌手解析数（三位一批，兼顾速度与平台风控） */
const ARTIST_RESOLVE_BATCH = 3;

/**
 * 回响页。
 */
export default function EchoView() {
    const navigate = useNavigate();

    /* ── 回响页交互（点击歌曲 / 歌手 / 专辑 / 歌单） ───── */

    /** 点歌曲：以单曲队列播放（回响不是推荐来源，上下文记 unknown） */
    const playEchoSong = useCallback((song: IEcho.IEchoSongStat) => {
        const item: IMusic.IMusicItem = {
            platform: song.platform,
            id: song.musicId,
            title: song.title,
            artist: song.artist,
            album: song.album,
            artwork: song.artwork,
        };
        trackPlayer.setPlayContext({ type: "unknown" });
        void trackPlayer.playMusicWithReplaceQueue([item], item);
    }, []);

    /** 点歌手：名字 → 平台歌手 id → 歌手页 */
    const openEchoArtist = useCallback(
        async (name: string) => {
            const [first] = splitArtistDisplayNames(name);
            if (!first) {
                return;
            }
            try {
                const artist = await resolveArtist(first);
                if (artist) {
                    navigate(buildArtistPath(artist));
                }
            } catch {
                // 解析失败不跳，保持页面不动
            }
        },
        [navigate],
    );

    /** 点专辑：历史事件没有 albumId，只有新数据可跳 */
    const openEchoAlbum = useCallback(
        (album: IEcho.IEchoSongStat & { albumId?: string }) => {
            if (!album.albumId || !album.platform) {
                return;
            }
            navigate(
                buildAlbumPath({
                    platform: album.platform,
                    id: album.albumId,
                    title: album.album ?? album.title,
                    artwork: album.artwork,
                }),
            );
        },
        [navigate],
    );

    /** 点歌单：查 `sheets` 表拿到平台后进歌单页（虚拟歌单查不到 → 不跳） */
    const openEchoSheet = useCallback(
        async (id: string) => {
            if (id.startsWith("recommend:")) {
                return;
            }
            try {
                const row = await musicSheetDB.sheets.get(id);
                const platform = (row as { platform?: string } | undefined)?.platform;
                if (!platform) {
                    return;
                }
                navigate(
                    `/main/musicsheet/${encodeURIComponent(platform)}/${encodeURIComponent(id)}`,
                );
            } catch {
                // 查不到就不跳
            }
        },
        [navigate],
    );
    const [range, setRange] = usePageStateMemory<IEcho.EchoRange>("echo:range", "MONTH");
    const [period, setPeriod] = usePageStateMemory<string>("echo:period", "");
    const [report, setReport] = useState<IEcho.IEchoStats | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string>("");
    /** 歌手名 → 歌手照片（解析不到就没有这个 key，渲染时回退歌曲封面） */
    const [artistAvatars, setArtistAvatars] = useState<Record<string, string>>({});

    const periods = useMemo(() => EchoReport.getAvailablePeriods(range), [range]);

    /**
     * 实际请求用的期间。
     *
     * **不能直接用 `period` state**：切「月 → 年」的那一帧里 `period` 还是
     * `2026-11`，拿它去请求 `YEAR` 会算出一个非法区间（旧实现就是这么崩的）。
     * 这里只在 `period` 属于当前范围的候选列表时才采用，否则回退到第一项，
     * 保证请求参数永远是 range 与 period 匹配的组合。
     */
    const activePeriod = useMemo(() => {
        if (range === "ALL") {
            return "ALL";
        }
        return period && periods.includes(period) ? period : periods[0] ?? "";
    }, [range, period, periods]);

    useEffect(() => {
        if (!activePeriod) {
            return;
        }
        let alive = true;
        setLoading(true);
        setError("");
        EchoReport.getEchoReport(range, activePeriod)
            .then((stats) => {
                if (alive) {
                    setReport(stats);
                }
            })
            .catch((caught) => {
                if (alive) {
                    setError(caught instanceof Error ? caught.message : String(caught));
                }
            })
            .finally(() => {
                if (alive) {
                    setLoading(false);
                }
            });
        return () => {
            alive = false;
        };
    }, [range, activePeriod]);

    /**
     * 解析 Top 歌手的照片。
     *
     * `resolveArtist` 内部按名字做了缓存，同一位歌手只会真正搜一次；
     * 这里仍分批（每批三位）并**逐批回填**：先到的照片先显示，
     * 不会为了等最后一位歌手把整块榜单卡住。
     * 解析失败 / 平台没有头像时保持无 key，渲染层回退到歌曲封面。
     */
    useEffect(() => {
        if (!report || report.topArtists.length === 0) {
            return;
        }
        let alive = true;
        const names = report.topArtists
            .slice(0, ARTIST_AVATAR_LIMIT)
            .map((artist) => artist.artist)
            .filter(Boolean);

        void (async () => {
            for (let start = 0; start < names.length; start += ARTIST_RESOLVE_BATCH) {
                const batch = names.slice(start, start + ARTIST_RESOLVE_BATCH);
                const resolved = await Promise.all(
                    batch.map(async (name) => {
                        try {
                            // 合唱串（"A / B"）搜整个串命中率很低，取第一位去搜
                            const query = splitArtistDisplayNames(name)[0] ?? name;
                            const hit = await resolveArtist(query);
                            return hit?.avatar ? ([name, hit.avatar] as const) : null;
                        } catch {
                            return null;
                        }
                    }),
                );
                if (!alive) {
                    return;
                }
                setArtistAvatars((prev) => {
                    const next = { ...prev };
                    resolved.forEach((item) => {
                        if (item) {
                            next[item[0]] = item[1];
                        }
                    });
                    return next;
                });
            }
        })();
        return () => {
            alive = false;
        };
    }, [report]);

    const narrative: INarrativeData | null = useMemo(() => {
        if (!report) {
            return null;
        }
        return { stats: report, periodDays: periodDayCount(report.period, report.generatedAt) };
    }, [report]);

    const compare = useMemo(() => {
        if (!report) {
            return null;
        }
        // 「全部」没有上一期可比，给一句累计描述，而不是「第一份回响」
        if (report.range === "ALL") {
            return {
                branch: "none" as const,
                text: `全部时间 · ${report.listeningDays} 天有播放`,
                first: false,
            };
        }
        if (report.comparison.kind === "first") {
            return { branch: "none" as const, text: "这是你的第一份回响", first: true };
        }
        const label = report.range === "MONTH" ? "上个月" : "去年";
        return {
            ...compareText(report.playCount, report.comparison.prev.playCount, report.range, label),
            first: false,
        };
    }, [report]);

    /** TOP 歌曲榜单（1–3 名由左侧舞台承担，右侧只列 4–10） */
    const songRank = useMemo<IRankListItem[]>(() => {
        if (!report) {
            return [];
        }
        return report.topSongs.slice(3, 10).map((song) => ({
            key: `${song.platform}-${song.musicId}`,
            title: song.title,
            subtitle: song.artist,
            meta: `${song.count} 次`,
            metaSub: ratioText(song.count, report.playCount),
            artwork: song.artwork,
            onClick: () => playEchoSong(song),
        }));
    }, [report, playEchoSong]);

    /** 前三首歌的封面：Hero 有数据时用它们铺一块宽羽化的底色 */
    const heroCovers = useMemo<string[]>(() => {
        if (!report) {
            return [];
        }
        return report.topSongs
            .slice(0, 3)
            .map((song) => toCoverUrl(song.artwork))
            .filter((cover): cover is string => Boolean(cover));
    }, [report]);

    /** 常听专辑 */
    const albums = useMemo(() => (report ? report.topAlbums.slice(0, 6) : []), [report]);

    /** 常听歌单（历史事件没有歌单上下文时为空，章节保留并给说明） */
    const sheets = useMemo(() => (report ? report.topSheets.slice(0, 6) : []), [report]);

    const text = (value: string | null): string => value ?? "—";

    if (loading && !report) {
        return (
            <div id="page-container" className="page-container echo-container">
                <div className="echo-skeleton">
                    <div className="echo-skeleton__bar echo-skeleton__bar--title" />
                    <div className="echo-skeleton__hero" />
                    <div className="echo-skeleton__grid">
                        <div className="echo-skeleton__block" />
                        <div className="echo-skeleton__block" />
                    </div>
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div id="page-container" className="page-container echo-container">
                <div className="echo-error">回响生成失败：{error}</div>
            </div>
        );
    }

    if (!report || !narrative) {
        return null;
    }

    const isBlank = report.playCount === 0;
    const topArtist = report.topArtists[0];
    /** Top1 歌手照片（平台没给头像时留空，随后回退歌曲封面） */
    const topArtistAvatar = topArtist ? artistAvatars[topArtist.artist] : undefined;
    const artistCover = toCoverUrl(topArtistAvatar || topArtist?.artwork);
    /** 歌手榜第 2–10 名：九宫格（Top1 已由左侧大卡承担） */
    const restArtists = report.topArtists.slice(1, ARTIST_AVATAR_LIMIT);
    /** 章节编号：固定八节，数据为空时显示说明而不是整节消失 */
    const chapter = {
        listener: "01",
        songs: "02",
        artists: "03",
        albums: "04",
        sheets: "05",
        focus: "06",
        time: "07",
        findings: "08",
    };

    return (
        <div id="page-container" className="page-container echo-container" data-loading={loading}>
            <header className="echo-header">
                <div className="echo-header__main">
                    <p className="echo-eyebrow">
                        <SvgAsset iconName="dashboard-speed" size={12} />
                        <span>{RANGE_CAPTION[report.range]}</span>
                        <span className="echo-eyebrow__dot" aria-hidden="true" />
                        <span>{formatPeriod(report.period)}</span>
                    </p>
                    <h1 className="echo-title">回响</h1>
                </div>
                <RangeSwitcher
                    range={range}
                    onRangeChange={setRange}
                    periods={periods}
                    period={activePeriod}
                    onPeriodChange={setPeriod}
                />
            </header>

            {isBlank ? (
                <div className="echo-blank">
                    <div className="echo-blank__disc">
                        <SvgAsset iconName="headphone" size={34} />
                    </div>
                    <h2>这段期间没有记录</h2>
                    <p>之前记下的仍然在，切换年月就能回看。</p>
                    <button type="button" className="echo-blank__button" onClick={() => navigate("/main/home")}>
                        回到首页
                    </button>
                </div>
            ) : (
                <>
                    {/* 01 你是怎样的听众：开篇数字区 */}
                    <SectionHeader index={chapter.listener} title="你是怎样的听众" subtitle="把这一段的耳朵，摊开来看看" />
                    <section className="echo-hero" data-has-covers={heroCovers.length > 0}>
                        {heroCovers.length ? (
                            <span className="echo-hero__collage" aria-hidden="true">
                                {heroCovers.map((cover) => (
                                    <span
                                        className="echo-hero__collage-layer"
                                        key={cover}
                                        style={{ backgroundImage: `url(${cover})` }}
                                    />
                                ))}
                                <span className="echo-hero__collage-scrim" />
                            </span>
                        ) : null}
                        <span className="echo-hero__glow" aria-hidden="true" />
                        <span className="echo-hero__grain" aria-hidden="true" />
                        <div className="echo-hero__main">
                            <p className="echo-hero__label">累计收听</p>
                            <div className="echo-hero__duration">
                                {durationParts(report.totalPlayedSec).map((part) => (
                                    <span className="echo-hero__duration-part" key={part.unit}>
                                        <strong>{part.value}</strong>
                                        <em>{part.unit}</em>
                                    </span>
                                ))}
                            </div>
                            {compare?.text ? (
                                <p className="echo-hero__compare" data-branch={compare.branch}>
                                    {compare.text}
                                </p>
                            ) : null}
                            <div className="echo-hero__stats">
                                <div className="echo-hero__stat">
                                    <b>{report.playCount}</b>
                                    <span>次播放</span>
                                    <em>{text(totalText(narrative))}</em>
                                </div>
                                <div className="echo-hero__stat">
                                    <b>{report.uniqueSongCount}</b>
                                    <span>首歌</span>
                                    <em>去重后听过的曲目</em>
                                </div>
                                <div className="echo-hero__stat">
                                    <b>{report.uniqueArtistCount}</b>
                                    <span>位歌手</span>
                                    <em>{text(artistsText(narrative))}</em>
                                </div>
                            </div>
                        </div>
                        <div className="echo-hero__side">
                            <CompletionRing rate={report.completionRate} size={156} />
                            <p className="echo-hero__side-caption">的歌曲被听到了最后</p>
                            <p className="echo-hero__side-hint">{text(completionText(narrative))}</p>
                        </div>
                    </section>

                    {/* 一段一段的短叙事，全部来自本地文案模板 */}
                    <div className="echo-chips">
                        {[daysText(narrative), streakText(narrative), peakHourText(narrative), focusText(narrative), gapText(narrative)]
                            .filter((item): item is string => Boolean(item))
                            .map((item) => (
                                <span className="echo-chip" key={item}>
                                    {item}
                                </span>
                            ))}
                    </div>

                    {/* 02 你听了什么 */}
                    <SectionHeader index={chapter.songs} title="你听了什么" subtitle="最常听的歌，和它们在这一段里出现的次数" />
                    <div className="echo-split echo-split--songs">
                        <TopSongsStage songs={report.topSongs.slice(0, 3)} playCount={report.playCount} onPlay={playEchoSong} />
                        <div className="echo-panel">
                            <div className="echo-panel__head">
                                <span className="echo-panel__title">TOP 10</span>
                                <span className="echo-panel__hint">第 4 – 10 名 · 按播放次数排序</span>
                            </div>
                            <RankList items={songRank} startIndex={4} emptyText="只有这 3 首反复在听" />
                        </div>
                    </div>

                    {/* 03 最常听的歌手 */}
                    <SectionHeader index={chapter.artists} title="最常听的歌手" subtitle="谁陪你度过了最多的时刻" />
                    <div className="echo-split echo-split--artists">
                        <div
                            className="echo-artist"
                            data-has-cover={artistCover ? "true" : "false"}
                            data-clickable={topArtist ? "true" : "false"}
                            onClick={topArtist ? () => void openEchoArtist(topArtist.artist) : undefined}
                        >
                            <CoverImage
                                artwork={topArtistAvatar || topArtist?.artwork}
                                fallbackArtwork={topArtist?.artwork}
                                variant="artist"
                                className="echo-artist__bg"
                            />
                            <span className="echo-artist__scrim" aria-hidden="true" />
                            <div className="echo-artist__body">
                                <span className="echo-artist__rank">#1</span>
                                <h3 className="echo-artist__name" title={topArtist?.artist}>
                                    {topArtist?.artist ?? "—"}
                                </h3>
                                <p className="echo-artist__meta">
                                    {topArtist
                                        ? `${topArtist.count} 次播放 · ${ratioText(topArtist.count, report.playCount) ?? "—"}`
                                        : "—"}
                                </p>
                            </div>
                        </div>
                        <div className="echo-panel echo-panel--artists">
                            <div className="echo-panel__head">
                                <span className="echo-panel__title">歌手榜</span>
                                <span className="echo-panel__hint">
                                    第 2 – 10 名 · 共 {report.uniqueArtistCount} 位
                                </span>
                            </div>
                            {restArtists.length > 0 ? (
                                <ol className="echo-artist-grid">
                                    {restArtists.map((artist, index) => {
                                        const rank = index + 2;
                                        return (
                                            <li
                                                className="echo-artist-grid__cell"
                                                key={`${artist.artist}-${rank}`}
                                                data-clickable="true"
                                                onClick={() => void openEchoArtist(artist.artist)}
                                            >
                                                <span className="echo-artist-grid__cover">
                                                    <CoverImage
                                                        artwork={artistAvatars[artist.artist] || artist.artwork}
                                                        fallbackArtwork={artist.artwork}
                                                        variant="artist"
                                                    />
                                                    <span className="echo-artist-grid__rank">{rank}</span>
                                                </span>
                                                <span className="echo-artist-grid__name" title={artist.artist}>
                                                    {artist.artist}
                                                </span>
                                                <span className="echo-artist-grid__meta">
                                                    {artist.count} 次 · {ratioText(artist.count, report.playCount) ?? "—"}
                                                </span>
                                            </li>
                                        );
                                    })}
                                </ol>
                            ) : (
                                <div className="echo-rank__empty">只有这一位歌手反复在听</div>
                            )}
                        </div>
                    </div>

                    {/* 04 常听专辑：历史事件可能没有专辑字段，此时保留章节并说明原因 */}
                    <SectionHeader index={chapter.albums} title="常听专辑" subtitle="被反复完整循环过的那几张" />
                    {albums.length > 0 ? (
                        <div className="echo-albums">
                            {albums.map((album) => {
                                return (
                                    <div
                                        className="echo-album"
                                        key={`${album.title}-${album.artist}`}
                                        data-clickable={album.albumId && album.platform ? "true" : "false"}
                                        onClick={() => openEchoAlbum(album)}
                                    >
                                        <div className="echo-album__cover">
                                            <CoverImage artwork={album.artwork} variant="album" />
                                        </div>
                                        <span className="echo-album__name" title={album.album}>
                                            {album.album}
                                        </span>
                                        <span className="echo-album__meta">{album.count} 次</span>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="echo-albums__empty">
                            这批播放记录里还没有专辑信息，从下一首开始会自动记录。
                        </div>
                    )}

                    {/* 05 常听歌单 */}
                    <SectionHeader index={chapter.sheets} title="常听歌单" subtitle="哪张歌单里，放出来的歌最多" />
                    {sheets.length > 0 ? (
                        <div className="echo-albums">
                            {sheets.map((sheet) => {
                                return (
                                    <div
                                        className="echo-album"
                                        key={sheet.id}
                                        data-clickable={sheet.id.startsWith("recommend:") ? "false" : "true"}
                                        onClick={() => void openEchoSheet(sheet.id)}
                                    >
                                        <div className="echo-album__cover">
                                            <CoverImage artwork={sheet.artwork} variant="sheet" />
                                        </div>
                                        <span className="echo-album__name" title={sheet.title || "未知歌单"}>
                                            {sheet.title || "未知歌单"}
                                        </span>
                                        <span className="echo-album__meta">{sheet.count} 次</span>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="echo-albums__empty">
                            还没有歌单播放记录。从歌单里双击一首歌开始播放，这里就会累计。
                        </div>
                    )}

                    {/* 06 你有多专一 */}
                    <SectionHeader index={chapter.focus} title="你有多专一" subtitle="循环、切走、深夜，都算数" />
                    <div className="echo-metrics">
                        <MetricCard
                            label="单曲循环之王"
                            icon="repeat-song"
                            size="lg"
                            accent
                            value={report.topLoopSong?.title ?? null}
                            hint={text(loopText(narrative))}
                        />
                        <MetricCard
                            label="最常被切走"
                            icon="skip-right"
                            size="lg"
                            value={report.mostSkippedSong?.title ?? null}
                            hint={text(skipText(narrative))}
                        />
                        <MetricCard
                            label="深夜之歌"
                            icon="clock"
                            size="lg"
                            value={report.topNightSong?.title ?? null}
                            hint={text(nightText(narrative))}
                        />
                        <MetricCard
                            label="一半的播放集中在"
                            icon="sparkles"
                            value={report.focusSongCount > 0 ? `${report.focusSongCount} 首` : null}
                            hint={text(focusText(narrative))}
                        />
                    </div>

                    {/* 06 时间与节奏 */}
                    <SectionHeader
                        index={chapter.time}
                        title="时间与节奏"
                        subtitle={text(peakHourText(narrative))}
                    />
                    <div className="echo-split echo-split--time">
                        <div className="echo-panel">
                            <div className="echo-panel__head">
                                <span className="echo-panel__title">听歌时段</span>
                                <span className="echo-panel__hint">
                                    {report.peakHour ? `峰值 ${report.peakHour.hour} 点 · ${report.peakHour.count} 次` : "暂无峰值"}
                                </span>
                            </div>
                            <HourBars histogram={report.hourHistogram} />
                        </div>
                        <div className="echo-panel">
                            <div className="echo-panel__head">
                                <span className="echo-panel__title">听歌日历</span>
                                <span className="echo-panel__hint">最近 13 周 · {report.listeningDays} 天在听</span>
                            </div>
                            <DayHeatmap heatmap={report.dailyHeatmap} until={report.generatedAt} />
                        </div>
                    </div>

                    {/* 07 有趣的发现 */}
                    <SectionHeader
                        index={chapter.findings}
                        title="有趣的发现"
                        subtitle="一些连你自己都没注意到的细节"
                    />
                    <div className="echo-metrics">
                        <MetricCard
                            label="最长一次收听"
                            icon="repeat-song-1"
                            value={
                                report.longestSessionSec > 0
                                    ? humanDuration(report.longestSessionSec * 1000)
                                    : null
                            }
                            hint={text(sessionText(narrative))}
                        />
                        <MetricCard
                            label="最长断更"
                            icon="clock"
                            value={report.longestGapDays > 0 ? `${report.longestGapDays} 天` : null}
                            hint={text(gapText(narrative))}
                        />
                        <MetricCard
                            label="新发现"
                            icon="sparkles"
                            value={report.newDiscovery.count > 0 ? `${report.newDiscovery.count} 首` : null}
                            hint={text(discoveryText(narrative))}
                        />
                        <MetricCard
                            label="新收藏"
                            icon="heart-outline"
                            value={report.newFavoriteCount > 0 ? `${report.newFavoriteCount} 张` : null}
                            hint={text(newFavText(narrative))}
                        />
                    </div>
                </>
            )}
        </div>
    );
}
