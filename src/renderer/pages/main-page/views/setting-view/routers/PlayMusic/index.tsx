import "./index.scss";
import RadioGroupSettingItem from "../../components/RadioGroupSettingItem";
import CheckBoxSettingItem from "../../components/CheckBoxSettingItem";
import { useOutputAudioDevices } from "@/hooks/useMediaDevices";
import ListBoxSettingItem from "../../components/ListBoxSettingItem";
import trackPlayer from "@renderer/core/track-player";
import { useTranslation } from "react-i18next";
import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import { useEffect, useState } from "react";
import { toast } from "react-toastify";
import {
    clearMediaCache,
    getMediaCacheStats,
    type IMediaCacheStats,
} from "@shared/media-cache/renderer";
import { dialogUtil, shellUtil } from "@shared/utils/renderer";
import { getPlaybackDiagState, openPlaybackLogDir } from "@shared/playback-diag/renderer";


export default function PlayMusic() {
    const audioDevices = useOutputAudioDevices();
    const { t } = useTranslation();

    return (
        <div className="setting-view--play-music-container">
            <CheckBoxSettingItem
                keyPath="playMusic.caseSensitiveInSearch"
                label={t("settings.play_music.case_sensitive_in_search")}
            ></CheckBoxSettingItem>
            {/* 点♥️时把这首歌同步到它自己平台账号的「我喜欢」（默认开）。
                关掉后连写请求都不发，本地收藏不受影响。 */}
            <CheckBoxSettingItem
                keyPath="playMusic.syncFavoriteToPlatform"
                label={t("settings.play_music.sync_favorite_to_platform")}
            ></CheckBoxSettingItem>
            {/* 这首歌所属平台不可播时，是否去其它平台的「我喜欢」里找同名歌曲兜底（默认开）。
                与上面那个开关**互不影响**：那个管「写」，这个管「读」。 */}
            <CheckBoxSettingItem
                keyPath="playMusic.likeFallbackToOtherPlatforms"
                label={t("settings.play_music.like_fallback_to_other_platforms")}
            ></CheckBoxSettingItem>
            {/* R6：搜索/整表入队时，四个平台的同一首歌合并成 1 条（默认开）。 */}
            <CheckBoxSettingItem
                keyPath="playback.dedupeAcrossPlatforms"
                label={t("settings.play_music.dedupe_across_platforms")}
            ></CheckBoxSettingItem>
            {/* R6：单首失败不弹，连续失败达阈值只弹一次概览（默认开）。 */}
            <CheckBoxSettingItem
                keyPath="playback.failureAggregation"
                label={t("settings.play_music.failure_aggregation")}
            ></CheckBoxSettingItem>
            {/* 首页「电台」无限播放卡（私人FM / 猜你喜欢）点击后：进刷歌（默认）或固定播放一批 */}
            <RadioGroupSettingItem
                label="电台无限播放卡的默认行为"
                keyPath="playMusic.defaultPlayMode"
                options={["shuffle", "fixed"]}
                renderItem={(it) =>
                    it === "shuffle" ? "进入刷歌模式（持续推新歌）" : "固定播放一批"
                }
            ></RadioGroupSettingItem>
            {/* 播放音质不在这里设：默认请求最高档，取不到会自动降档，
                实际档位显示在播放页的音质标签上 */}
            <RadioGroupSettingItem
                label={t("settings.play_music.when_quality_missing")}
                keyPath="playMusic.whenQualityMissing"
                options={["lower", "higher", "skip"]}
                renderItem={it => t("settings.play_music.play_" + it + "_quality_version")}
            ></RadioGroupSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.when_play_error")}
                keyPath="playMusic.playError"
                options={["pause", "skip"]}
                renderItem={it => {
                    if (it === "pause") {
                        return t("settings.play_music.pause");
                    } else {
                        return t("settings.play_music.skip_to_next");
                    }
                }}
            ></RadioGroupSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.double_click_music_list")}
                keyPath="playMusic.clickMusicList"
                options={["normal", "replace"]}
                renderItem={it => {
                    if (it === "normal") {
                        return t("settings.play_music.add_music_to_playlist");
                    } else {
                        return t("settings.play_music.replace_playlist_with_musiclist");
                    }
                }}

            ></RadioGroupSettingItem>
            <ListBoxSettingItem
                label={t("settings.play_music.audio_output_device")}
                keyPath="playMusic.audioOutputDevice"
                renderItem={(item) => {
                    return item ? item.label : t("common.default");
                }}
                width={"320px"}
                onChange={async (evt, item) => {
                    evt.preventDefault();
                    await trackPlayer.setAudioOutputDevice(item.deviceId);
                    AppConfig.setConfig({
                        "playMusic.audioOutputDevice": item.toJSON(),
                    });
                }}
                options={audioDevices}
            ></ListBoxSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.when_device_removed")}
                keyPath="playMusic.whenDeviceRemoved"
                renderItem={it => {
                    if (it === "pause") {
                        return t("settings.play_music.pause");
                    } else {
                        return t("settings.play_music.continue_playing");
                    }
                }}
                options={["pause", "play"]}
            ></RadioGroupSettingItem>

            <CacheSetting></CacheSetting>
            <SyncShrinkThresholdSetting></SyncShrinkThresholdSetting>
            <DiagnosticLogSetting></DiagnosticLogSetting>
        </div>
    );
}

/**
 * 播放诊断日志设置。
 *
 * 逐事件写 `userData/logs/playback-YYYY-MM-DD.jsonl`（按天轮转、保留 7 天），
 * 用于事后分析「有时能播、有时播不了」。开发版默认开、打包版默认关。
 */
function DiagnosticLogSetting() {
    const { t } = useTranslation();
    const enabled = useAppConfig("playback.diagnosticLog");
    const [dir, setDir] = useState<string>("");
    const [todayFile, setTodayFile] = useState<string>("");

    useEffect(() => {
        void getPlaybackDiagState().then((state) => {
            if (state) {
                setDir(state.dir);
                setTodayFile(state.todayFile);
            }
        });
    }, [enabled]);

    return (
        <div className="setting-view--cache-block">
            <div className="setting-view--cache-title">
                {t("settings.play_music.diagnostic_log")}
            </div>
            <p className="setting-view--cache-desc">
                {t("settings.play_music.diagnostic_log_desc")}
            </p>
            <CheckBoxSettingItem
                keyPath="playback.diagnosticLog"
                label={t("settings.play_music.diagnostic_log")}
            ></CheckBoxSettingItem>
            <div className="setting-view--cache-row">
                <span className="setting-view--cache-label">
                    {t("settings.play_music.diagnostic_log_dir")}
                </span>
                <span
                    className="setting-view--cache-path-inline"
                    title={todayFile || dir}
                >
                    {dir || "userData/logs"}
                </span>
            </div>
            <div className="setting-view--cache-actions">
                <button
                    type="button"
                    className="setting-view--cache-btn"
                    onClick={() => {
                        void openPlaybackLogDir();
                    }}
                >
                    {t("settings.play_music.open_log_dir")}
                </button>
            </div>
        </div>
    );
}

/** 减少保护阈值的允许区间（首） */
const SHRINK_THRESHOLD_MIN = 1;
const SHRINK_THRESHOLD_MAX = 1000;
/** 配置缺失 / 非法时的回退值（与默认配置一致） */
const SHRINK_THRESHOLD_FALLBACK = 5;

/**
 * 把任意配置值收敛成输入框里的合法数字。
 *
 * `<= 0`（关闭保护）在 UI 上按默认 5 展示：本期产品口径是「阈值 1–1000」，
 * 关闭保护属于高级用法，只通过配置文件生效，设置页不提供 0。
 */
function normalizeShrinkThreshold(value: unknown): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return SHRINK_THRESHOLD_FALLBACK;
    }
    return Math.min(
        SHRINK_THRESHOLD_MAX,
        Math.max(SHRINK_THRESHOLD_MIN, Math.round(parsed)),
    );
}

/**
 * 订阅同步减少保护设置（W5）。
 *
 * 平台返回的歌曲比本地少时，若会被删掉的条目数达到该阈值：
 * - 手动「更新」→ 弹窗确认「本地保留 / 按平台删除」；
 * - 自动同步 → 不弹、不删，只标一次「已跳过」。
 */
function SyncShrinkThresholdSetting() {
    const { t } = useTranslation();
    const configured = useAppConfig("playMusic.syncShrinkThreshold") as number;
    /** 输入框里的临时字符串，失焦 / 回车才写回配置 */
    const [input, setInput] = useState<string>(String(normalizeShrinkThreshold(configured)));

    // 配置被别处改动（例如恢复备份）时，让输入框跟上
    useEffect(() => {
        setInput(String(normalizeShrinkThreshold(configured)));
    }, [configured]);

    /**
     * 提交输入框：空 / 非法回退 5，越界钳制到 [1, 1000]。
     */
    const commit = (): void => {
        const raw = input.trim();
        const parsed = Number(raw);
        if (!raw || !Number.isFinite(parsed) || parsed <= 0) {
            setInput(String(SHRINK_THRESHOLD_FALLBACK));
            if (normalizeShrinkThreshold(configured) !== SHRINK_THRESHOLD_FALLBACK) {
                AppConfig.setConfig({
                    "playMusic.syncShrinkThreshold": SHRINK_THRESHOLD_FALLBACK,
                });
            }
            return;
        }
        const clamped = Math.min(
            SHRINK_THRESHOLD_MAX,
            Math.max(SHRINK_THRESHOLD_MIN, Math.round(parsed)),
        );
        setInput(String(clamped));
        if (clamped !== normalizeShrinkThreshold(configured)) {
            AppConfig.setConfig({ "playMusic.syncShrinkThreshold": clamped });
        }
    };

    return (
        <div className="setting-view--cache-block">
            <div className="setting-view--cache-title">
                {t("settings.play_music.sync_shrink_threshold")}
            </div>
            <p className="setting-view--cache-desc">
                {t("settings.play_music.sync_shrink_threshold_desc")}
            </p>
            <div className="setting-view--cache-row">
                <span className="setting-view--cache-label">
                    {t("settings.play_music.sync_shrink_threshold")}
                </span>
                <input
                    className="setting-view--cache-number"
                    type="number"
                    inputMode="numeric"
                    min={SHRINK_THRESHOLD_MIN}
                    max={SHRINK_THRESHOLD_MAX}
                    step={1}
                    value={input}
                    onChange={(event) => {
                        setInput(event.target.value);
                    }}
                    onBlur={commit}
                    onKeyDown={(event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            commit();
                            event.currentTarget.blur();
                        }
                    }}
                ></input>
                <span className="setting-view--cache-unit">首</span>
            </div>
        </div>
    );
}

/** 缓存占用上限的允许区间（MB），与主进程的 `Math.max(256, ...)` 兜底保持一致 */
const CACHE_SIZE_MIN_MB = 256;
const CACHE_SIZE_MAX_MB = 51200;
/** 输入框上下箭头的步进（MB），256 的倍数便于凑出整数 GB */
const CACHE_SIZE_STEP_MB = 256;
/** 配置缺失 / 非法时的回退值（MB） */
const CACHE_SIZE_FALLBACK_MB = 2048;

/**
 * 播放缓存设置。
 *
 * 缓存的作用是把播过的歌落盘，下次直接读本地（断网也能放）。
 * 缓存文件按源原始编码保存为通用音频格式（mp3 / FLAC 等），可直接被其它播放器打开。
 */
function CacheSetting() {
    const enabled = useAppConfig("cache.enableMediaCache");
    const maxSizeMB = useAppConfig("cache.maxSizeMB") as number;
    const [stats, setStats] = useState<IMediaCacheStats | null>(null);
    const [busy, setBusy] = useState(false);
    /** 输入框里的临时字符串，失焦 / 回车才写回配置 */
    const [sizeInput, setSizeInput] = useState<string>(
        String(maxSizeMB || CACHE_SIZE_FALLBACK_MB),
    );

    const refresh = () => {
        void getMediaCacheStats().then(setStats);
    };

    useEffect(() => {
        refresh();
    }, []);

    // 配置被别处改动（例如恢复备份）时，让输入框跟上
    useEffect(() => {
        setSizeInput(String(maxSizeMB || CACHE_SIZE_FALLBACK_MB));
    }, [maxSizeMB]);

    /**
     * 把输入框的值提交到配置。
     *
     * 空串 / NaN 回退到当前配置值，越界值钳制到 [256, 51200]，
     * 避免写出一个会让缓存管理器算不出上限的数字。
     */
    const commitSize = (): void => {
        const current = Number(maxSizeMB) || CACHE_SIZE_FALLBACK_MB;
        const raw = sizeInput.trim();
        const parsed = Number(raw);

        if (!raw || !Number.isFinite(parsed)) {
            setSizeInput(String(current));
            return;
        }

        const clamped = Math.min(
            CACHE_SIZE_MAX_MB,
            Math.max(CACHE_SIZE_MIN_MB, Math.round(parsed)),
        );
        setSizeInput(String(clamped));

        if (clamped !== current) {
            AppConfig.setConfig({ "cache.maxSizeMB": clamped });
        }
    };

    const formatBytes = (bytes: number): string => {
        if (!bytes) {
            return "0 MB";
        }
        const mb = bytes / 1024 / 1024;
        return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
    };

    /** 选择新的缓存目录；换目录后旧缓存不迁移 */
    const changeCacheDir = async (): Promise<void> => {
        const picked = await dialogUtil.showOpenDialog({
            title: "选择缓存目录",
            properties: ["openDirectory", "createDirectory"],
        });
        const dir = picked.filePaths?.[0];
        if (picked.canceled || !dir) {
            return;
        }
        AppConfig.setConfig({ "cache.dir": dir });
        // 换目录后统计要重算，旧目录里的文件仍留在原处
        setTimeout(() => refresh(), 300);
        toast.success("缓存目录已更新");
    };

    /** 在系统文件管理器里打开缓存目录 */
    const openCacheDir = (): void => {
        if (stats?.dir) {
            shellUtil.openPath(stats.dir);
        }
    };

    /** 清空全部缓存文件 */
    const clearCache = async (): Promise<void> => {
        setBusy(true);
        try {
            const next = await clearMediaCache();
            setStats(next);
            toast.success("缓存已清空");
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="setting-view--cache-block">
            <div className="setting-view--cache-title">播放缓存</div>
            <p className="setting-view--cache-desc">
                把播放过的歌曲保存到本地，下次直接读取（断网也能播放）。
                缓存文件按源原始编码保存为通用音频格式（mp3 / FLAC 等），可直接用其它播放器打开。
            </p>

            <CheckBoxSettingItem
                keyPath="cache.enableMediaCache"
                label="启用播放缓存"
            ></CheckBoxSettingItem>

            <div className="setting-view--cache-row">
                <span className="setting-view--cache-label">占用上限</span>
                <input
                    className="setting-view--cache-number"
                    type="number"
                    inputMode="numeric"
                    min={CACHE_SIZE_MIN_MB}
                    max={CACHE_SIZE_MAX_MB}
                    step={CACHE_SIZE_STEP_MB}
                    disabled={!enabled}
                    value={sizeInput}
                    onChange={(event) => {
                        setSizeInput(event.target.value);
                    }}
                    onBlur={commitSize}
                    onKeyDown={(event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            commitSize();
                            event.currentTarget.blur();
                        }
                    }}
                ></input>
                <span className="setting-view--cache-unit">MB</span>
            </div>

            <div className="setting-view--cache-row">
                <span className="setting-view--cache-label">当前占用</span>
                <span className="setting-view--cache-value">
                    {stats ? `${formatBytes(stats.bytes)} · ${stats.count} 首` : "统计中…"}
                </span>
            </div>

            <div className="setting-view--cache-row">
                <span className="setting-view--cache-label">缓存目录</span>
                <span className="setting-view--cache-path-inline" title={stats?.dir ?? ""}>
                    {stats?.dir || "默认目录"}
                </span>
            </div>

            <div className="setting-view--cache-actions">
                <button
                    type="button"
                    className="setting-view--cache-btn"
                    onClick={changeCacheDir}
                >
                    更改
                </button>
                <button
                    type="button"
                    className="setting-view--cache-btn"
                    onClick={openCacheDir}
                >
                    打开
                </button>
                <button
                    type="button"
                    className="setting-view--cache-btn"
                    disabled={busy || !stats?.count}
                    onClick={clearCache}
                >
                    {busy ? "清理中…" : "一键清理"}
                </button>
            </div>

            <p className="setting-view--cache-hint">
                更换目录不会迁移旧缓存，可先「一键清理」再换。
            </p>
        </div>
    );
}
