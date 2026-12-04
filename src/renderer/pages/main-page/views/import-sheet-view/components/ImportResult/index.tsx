/**
 * @file import-sheet-view/components/ImportResult/index.tsx
 * @description
 * 导入预览结果（T38）：歌单名 / 封面 / 首数 / 前 20 行 / 边界提示 / 播放全部。
 *
 * **「播放全部」绝不预取播放地址**：100 首歌预取 100 次等于导入就触发 100 个取址请求，
 * 会被平台限流。只有用户真的点了播放，才由 `trackPlayer` 逐首懒解析（带 loading）。
 *
 * ## 汽水要额外提示「只有曲目信息」
 *
 * 汽水的 luna 接口**只给列表不给播放地址**（取址端点有版本风控，详见
 * `platform-adapter/main/adapters/qishui.ts` 文件头）。所以导入后曲目是完整的，
 * 但点「播放全部」会逐首去试音源：用户没装支持汽水的音源时，表现是
 * 「一首首自动跳过、像点了没反应」。
 *
 * 这里**只加一条说明**，**不禁用按钮**：装了声明支持 qishui 的音源脚本就能正常播，
 * 禁用反而挡路。判定与渲染都只认 `platform === "qishui"`，其它平台一个像素都不变。
 */
import { useState } from "react";
import { toast } from "react-toastify";
import SvgAsset from "@/renderer/components/SvgAsset";
import { onlinePlatformLabel } from "@/common/constant";
import { secondsToDuration } from "@/common/time-util";
import trackPlayer from "@renderer/core/track-player";

interface IImportResultProps {
    /** 预览数据 */
    preview: ISheet.IImportPreview;
}

/** 预览行最多展示多少条 */
const PREVIEW_ROWS = 20;

/** 汽水「只给曲目信息」的提示文案（产品口径，别随手改） */
const QISHUI_PLAYABLE_HINT =
    "汽水音乐只提供曲目信息，播放需要你的音源支持汽水。若点播放没声音，请先导入支持汽水的音源脚本。";

/**
 * 平台展示名。
 *
 * `preview.platform` 是开放字符串（适配器 key），直接渲染会把「qishui」原样抛给用户；
 * 这里走 `onlinePlatformLabel`（`@common/constant`，纯常量表、**不 import 主进程模块**，
 * 不会把 axios 带进渲染进程）翻译成「汽水音乐」等中文名，表里没有就原样回退。
 *
 * @param platform 平台 key
 * @returns 面向用户的平台名
 */
function platformLabel(platform: string): string {
    return (onlinePlatformLabel as Record<string, string | undefined>)[platform] ?? platform;
}

/**
 * 导入结果预览。
 *
 * @param props 属性
 */
export default function ImportResult(props: IImportResultProps) {
    const { preview } = props;
    const [playing, setPlaying] = useState(false);
    /** 封面加载失败 → 回落图标（否则是一块空白） */
    const [coverFailed, setCoverFailed] = useState(false);

    const rows = preview.songs.slice(0, PREVIEW_ROWS);

    /**
     * 预览里是否含**汽水**曲目 → 决定是否显示「只有曲目信息」的提示条。
     *
     * 只认 `qishui`：其它平台要么有取址实现，要么走各自的错误提示，
     * 不该在这里替它们猜「能不能播」。
     */
    const hasQishuiSongs = preview.songs.some((song) => song.platform === "qishui");

    /**
     * 播放全部：点的那一刻才解析地址（不预取）。
     */
    const playAll = async () => {
        if (preview.songs.length === 0 || playing) {
            return;
        }
        setPlaying(true);
        try {
            await trackPlayer.playMusicWithReplaceQueue(preview.songs, preview.songs[0]);
        } catch (error) {
            toast.error(`播放失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setPlaying(false);
        }
    };

    return (
        <div className="import-sheet--card import-sheet--result">
            <div className="import-sheet--result-head">
                <div className="import-sheet--cover">
                    {preview.cover && !coverFailed ? (
                        <img src={preview.cover} alt="" onError={() => setCoverFailed(true)} />
                    ) : (
                        <SvgAsset iconName="musical-note" size={22} />
                    )}
                </div>
                <div className="import-sheet--meta">
                    <div className="import-sheet--title">{preview.title || "未命名歌单"}</div>
                    <div className="import-sheet--sub">
                        <span>{platformLabel(preview.platform)}</span>
                        <span>·</span>
                        <span>{preview.songs.length} 首</span>
                        {preview.duplicated ? (
                            <span className="import-sheet--badge">已订阅过该歌单</span>
                        ) : null}
                    </div>
                </div>
                <button
                    type="button"
                    className="import-sheet--play"
                    disabled={playing || preview.songs.length === 0}
                    onClick={playAll}
                >
                    <SvgAsset iconName={playing ? "rolling-1s" : "play"} size={15} />
                    <span>{playing ? "正在播放…" : "播放全部"}</span>
                </button>
            </div>

            {preview.boundary.truncatedText ? (
                <div className="import-sheet--boundary">{preview.boundary.truncatedText}</div>
            ) : null}
            {preview.boundary.skippedText ? (
                <div className="import-sheet--boundary">{preview.boundary.skippedText}</div>
            ) : null}
            {/* 汽水：只导入曲目信息，播放依赖用户自己的音源。**不**禁用「播放全部」 */}
            {hasQishuiSongs ? (
                <div className="import-sheet--playable-hint">{QISHUI_PLAYABLE_HINT}</div>
            ) : null}

            <div className="import-sheet--rows">
                {rows.map((song, index) => (
                    <div className="import-sheet--row" key={`${song.id}-${index}`}>
                        <span className="import-sheet--row-index">{index + 1}</span>
                        <span className="import-sheet--row-title">{song.title}</span>
                        <span className="import-sheet--row-artist">{song.artist}</span>
                        <span className="import-sheet--row-duration">
                            {song.duration ? secondsToDuration(song.duration) : "--:--"}
                        </span>
                    </div>
                ))}
                {preview.songs.length > PREVIEW_ROWS ? (
                    <div className="import-sheet--rows-more">
                        仅展示前 {PREVIEW_ROWS} 行，导入后可见全部 {preview.songs.length} 首
                    </div>
                ) : null}
            </div>
        </div>
    );
}
