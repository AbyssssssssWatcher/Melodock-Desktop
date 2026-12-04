/**
 * @file renderer/core/echo/singleton.ts
 * @description
 * 回响埋点的**生产装配**：把 `recorder`（纯逻辑）接到真实 Dexie 与真实播放器事件上。
 *
 * 这里是唯一 import `music-sheet-db` / `track-player/enum` 的地方；
 * `recorder.ts` / `played-timer.ts` 保持离线可测。
 *
 * ## 订阅点（唯一）
 * 播放器在**两个生命周期边界**派发 `PlayEventFlush`：
 * 1. `setCurrentMusic` 里「歌曲将要被替换」时；
 * 2. `audioController.onEnded` 里「自然播完」时。
 *
 * 修复前，一次「自然播完」会同步级联三次结算：`onEnded` 的 `PlayEventFlush`、
 * `setCurrentMusic` 的 `PlayEventFlush`、`MusicChanged` 订阅里主动调的 `flush()`。
 * 早期注释宣称「结算后计时器清零 → 靠门限幂等」，这个假设**只在 flush 串行时成立**：
 * `recorder.flush()` 是 async，三次都在第一个 await 之前执行，于是三次都读到同一份
 * 累计时长，写出 3 条重复事件。真正的修复在 `recorder.ts`（同步消费 + 段级重入保护）；
 * 这里删掉 `MusicChanged` 订阅里的那次 `flush()` 后，播放器只剩 2 次 `PlayEventFlush`。
 */

import { PlayerState } from "@/common/constant";
import { PlayerEvents } from "@/renderer/core/track-player/enum";
import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import { nanoid } from "nanoid";
import { createPlayedTimer } from "./played-timer";
import {
    createPlayEventRecorder,
    type IEchoEventWriter,
    type IPlayEventRecorder,
    type IRecordContext,
} from "./recorder";

/** 播放器上下文（`IPlayContext` 的结构子集） */
export interface IPlayContextLike {
    type: "sheet" | "search" | "recommend" | "local" | "unknown";
    sheetId?: string;
    /** 推荐来源：`daily` = 每日推荐，`shuffle` = 刷歌（回响按此分桶） */
    recommendId?: "daily" | "shuffle";
}

/** 播放器最小结构（避免 import 整个 track-player 造成循环依赖） */
export interface IPlayEventSource {
    /** 订阅既有事件（`eventemitter3` 的签名，payload 由播放器定义） */
    on(event: string, callback: (...args: never[]) => void): void;
    /** 当前播放上下文（T08 提供） */
    getPlayContext(): IPlayContextLike;
}

/** 写库端口（Dexie 实现） */
export const dexieEchoWriter: IEchoEventWriter = {
    async addPlayEvent(event) {
        await musicSheetDB.playEvents.put(event);
    },
    async ensureFirstSeen(key, firstPlayedAt) {
        const exist = await musicSheetDB.playFirstSeen.get(key);
        if (!exist) {
            await musicSheetDB.playFirstSeen.put({ key, firstPlayedAt });
        }
    },
};

/** 订阅时持有的播放器引用（供 `getContext` 使用） */
let attachedPlayer: IPlayEventSource | null = null;

/** 幂等标记：HMR / 重复 setup 只允许订阅一次，避免一条播放记两条 */
let attached = false;

/**
 * 把播放器的 `IPlayContext` 归一成事件的六值 `context`。
 *
 * `unknown`（入口没标来源）归到 `queue` —— 事件口径只有六值，`queue` 是最中性的默认。
 *
 * @param context 播放器上下文
 * @returns 事件上下文
 */
function toRecordContext(context: IPlayContextLike): IRecordContext {
    switch (context?.type) {
        case "sheet":
            return { type: "sheet", id: context.sheetId };
        case "search":
            return { type: "search" };
        case "recommend":
            /**
             * 推荐也要带 id：回响的「常听歌单」把 `daily` / `shuffle` 当成
             * 两个虚拟歌单统计（否则这些播放要么进不了榜，要么显示成「未知歌单」）。
             */
            return { type: "recommend", id: context.recommendId };
        case "local":
            return { type: "local" };
        default:
            return { type: "queue" };
    }
}

/** 生产记录器（单例） */
export const playEventRecorder: IPlayEventRecorder = createPlayEventRecorder(
    {
        writer: dexieEchoWriter,
        id: () => nanoid(),
        getContext: () => {
            if (!attachedPlayer) {
                return { type: "queue" };
            }
            return toRecordContext(attachedPlayer.getPlayContext());
        },
    },
    createPlayedTimer(),
);

/**
 * 把记录器接到播放器事件上（幂等）。
 *
 * @param player 播放器（`trackPlayer`）
 */
export function attachPlayEventRecorder(player: IPlayEventSource): void {
    attachedPlayer = player;
    if (attached) {
        return;
    }
    attached = true;

    // 1) 切歌：只负责「开启新一首」。
    //    结算已由紧邻的 PlayEventFlush 完成 —— `setCurrentMusic` 里 `PlayEventFlush`
    //    与 `MusicChanged` 同处 `!isCurrentMusic(...)` 同步块且 Flush 一定在前；
    //    清空 currentMusic 为 null 也走同一分支。
    //    全仓 `PlayEventFlush` 共 2 处 emit（`audioController.onEnded` 与 `setCurrentMusic`
    //    各一处），`MusicChanged` 仅 1 处（就是上面 `setCurrentMusic` 那次），
    //    不存在「只发 MusicChanged」的路径。
    //    这里再加一次 flush 只会多制造一次重入调用；recorder 的段级重入保护才是主修复。
    player.on(PlayerEvents.MusicChanged, (...args: never[]) => {
        playEventRecorder.handleMusicChanged((args[0] as IMusic.IMusicItem | null) ?? null);
    });

    // 2) 播放态：只有 Playing 才算走表，缓冲/暂停都停表
    player.on(PlayerEvents.StateChanged, (...args: never[]) => {
        playEventRecorder.handlePlayState(args[0] === PlayerState.Playing);
    });

    // 3) 结算点（播放器在两处生命周期边界派发）
    player.on(PlayerEvents.PlayEventFlush, () => {
        void playEventRecorder.flush();
    });
}

export type { IPlayEventRecorder, IEchoEventWriter, IRecordContext };
export { createPlayEventRecorder, computeThresholdMs, flushPlayEvent } from "./recorder";
