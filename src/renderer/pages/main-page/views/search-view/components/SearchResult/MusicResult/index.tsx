import React, { memo, useCallback } from "react";
import { toast } from "react-toastify";
import MusicList from "@/renderer/components/MusicList";
import SvgAsset from "@/renderer/components/SvgAsset";
import { RepeatMode, RequestStateCode } from "@/common/constant";
import trackPlayer from "@renderer/core/track-player";
import useSearch from "../../../hooks/useSearch";

interface IMediaResultProps {
    data: IMusic.IMusicItem[];
    state: RequestStateCode;
    pluginHash: string;
}

/**
 * 搜索结果的「歌曲」标签页：工具条（播放全部 / 随机播放）+ 列表。
 *
 * ## 为什么工具条只在这一层、且只服务这一份 `data`
 *
 * `SearchResult/index.tsx` 已经把四个平台的 `music` 结果合并、并按相关性重排后
 * 整份传给这里 —— 这就是「用户此刻看到的搜索结果」。「播放全部」播的必须是
 * 这一份，换个地方重新搜一次反而可能拿到顺序不同、数量不同的列表。
 *
 * ## 为什么两个按钮不能省成「一个播放 + 一个随机模式开关」
 *
 * 随机播放要先 `setRepeatMode(Shuffle)` 再 `playMusicWithReplaceQueue` —— 顺序和
 * 专辑页 `album-view` 完全一致：`replaceQueue` 内部**不会**按新模式下打乱，
 * 反过来先起播再切模式，第一首之后的顺序仍然是原顺序，用户会以为随机没生效。
 *
 * ## 播放上下文标 `search`
 *
 * `IPlayContext.type` 本来就有 `search` 这一档（回响统计按来源分桶）。
 * 不标的话这首歌会被记成上一次入口的上下文（比如从歌单页跳过来就一直记 `sheet`）。
 */
function MusicResult(props: IMediaResultProps) {
    const { data, state, pluginHash } = props;
    const search = useSearch();

    /** 空列表时两个按钮都禁用（工具条本身保留，避免列表高度跳一下） */
    const empty = data.length === 0;

    /** 播放全部：整份搜索结果替换播放队列 */
    const playAll = useCallback(async () => {
        if (data.length === 0) {
            return;
        }
        try {
            trackPlayer.setPlayContext?.({ type: "search" });
            await trackPlayer.playMusicWithReplaceQueue(data, undefined, { source: "search" });
        } catch (error) {
            toast.error(`播放失败：${(error as Error)?.message ?? "未知错误"}`);
        }
    }, [data]);

    /** 随机播放：先切成随机模式再起播，否则队列不会被内部打乱 */
    const playShuffle = useCallback(async () => {
        if (data.length === 0) {
            return;
        }
        try {
            trackPlayer.setPlayContext?.({ type: "search" });
            trackPlayer.setRepeatMode(RepeatMode.Shuffle);
            await trackPlayer.playMusicWithReplaceQueue(data, undefined, { source: "search" });
        } catch (error) {
            toast.error(`播放失败：${(error as Error)?.message ?? "未知错误"}`);
        }
    }, [data]);

    return (
        <>
            {/*
             * 工具条固定在列表上方，**始终渲染**（哪怕结果是 0 条）：
             * 搜索「正在加载」→「有结果」之间工具条突然长出来，会把下面的列表顶一下。
             */}
            <div className="search-view--music-actions" role="toolbar" aria-label="搜索结果操作">
                <button
                    type="button"
                    className="search-view--music-action search-view--music-action--primary"
                    onClick={playAll}
                    disabled={empty}
                    title={empty ? "还没有搜索结果" : `播放全部 ${data.length} 首搜索结果`}
                >
                    <SvgAsset iconName="play" />
                    <span>播放全部{empty ? "" : ` ${data.length}`}</span>
                </button>
                <button
                    type="button"
                    className="search-view--music-action"
                    onClick={playShuffle}
                    disabled={empty}
                    title={empty ? "还没有搜索结果" : "随机播放全部搜索结果"}
                >
                    <SvgAsset iconName="shuffle" />
                    <span>随机播放</span>
                </button>
            </div>

            <MusicList
                doubleClickBehavior="normal"
                musicList={data}
                state={state}
                /**
                 * 来源平台角标。
                 *
                 * 搜索页把四个平台的结果拼成一个列表，跨平台同名歌曲**不去重**，
                 * 不标来源的话用户会看到两行一模一样的歌，无从分辨该播哪个。
                 */
                showSourcePlatform
                onPageChange={() => {
                    search(undefined, undefined, "music", pluginHash);
                }}
                virtualProps={{
                    fallbackRenderCount: -1,
                }}
            ></MusicList>
        </>
    );
}

export default memo(
    MusicResult,
    (prev, curr) =>
        prev.data === curr.data &&
    prev.state === curr.state &&
    prev.pluginHash === curr.pluginHash,
);
