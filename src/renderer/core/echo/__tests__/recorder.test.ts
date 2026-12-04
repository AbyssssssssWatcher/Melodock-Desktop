/**
 * @file T43 · 播放事件记录器单测（纯离线，注入时钟 + 内存 writer）
 * @description
 * 运行：`npx tsx --test src/renderer/core/echo/__tests__/recorder.test.ts`
 *
 * 不碰 Dexie（`fake-indexeddb` 在本项目不可用，T08 踩过）：
 * 写库走 `IEchoEventWriter` 端口，时钟走注入的 `wall / mono`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
    computeThresholdMs,
    createPlayEventRecorder,
    type IEchoEventWriter,
    type IRecordContext,
} from "../recorder";
import { createPlayedTimer } from "../played-timer";
import { ECHO } from "../consts";

/** 虚拟时钟：墙钟 + 单调钟一起推进 */
function makeClock(startWall = 1_700_000_000_000) {
    const state = { wall: startWall, mono: 0 };
    return {
        now: () => state.wall,
        monoNow: () => state.mono,
        /** 同时推进两个钟（模拟真实「时间流逝」） */
        advance(ms: number) {
            state.wall += ms;
            state.mono += ms;
        },
        /** 只推进墙钟（模拟暂停期间时间流逝，单调钟也走，但不在播放态） */
        get wall() {
            return state.wall;
        },
    };
}

/** 内存写库端口 */
function makeWriter() {
    const events: IEcho.IPlayEvent[] = [];
    const firstSeen = new Map<string, number>();
    const calls = { addPlayEvent: 0 };
    const writer: IEchoEventWriter = {
        async addPlayEvent(event) {
            calls.addPlayEvent += 1;
            events.push(event);
        },
        async ensureFirstSeen(key, firstPlayedAt) {
            if (!firstSeen.has(key)) {
                firstSeen.set(key, firstPlayedAt);
            }
        },
    };
    return { writer, events, firstSeen, calls };
}

/** 造一首歌 */
function song(id: string, duration: number, title = `歌${id}`): IMusic.IMusicItem {
    return { platform: "wy", id, title, artist: "歌手", duration } as IMusic.IMusicItem;
}

/**
 * 造记录器（带可控时钟与内存端口）。
 */
function makeRecorder(context: IRecordContext = { type: "sheet", id: "s1" }) {
    const clock = makeClock();
    const w = makeWriter();
    let seq = 0;
    const recorder = createPlayEventRecorder(
        {
            writer: w.writer,
            id: () => `id-${++seq}`,
            now: clock.now,
            monoNow: clock.monoNow,
            getContext: () => context,
        },
        createPlayedTimer(),
    );
    return { recorder, clock, ...w };
}

test("[T43-2] 门限：时长 20s → 10s；时长缺失 → 30s", () => {
    assert.equal(computeThresholdMs(20), 10_000, "20 秒的歌门限是 10 秒（时长一半）");
    assert.equal(computeThresholdMs(0), ECHO.LISTEN_MIN_MS);
    assert.equal(computeThresholdMs(undefined as unknown as number), ECHO.LISTEN_MIN_MS);
    assert.equal(computeThresholdMs(600), ECHO.LISTEN_MIN_MS, "长歌封顶 30s");
});

test("[T43-3] 只播 5s 切走 → 不写事件；播 12s 切走 → 写 1 条且 completed=false", async () => {
    // 5s：门限 10s（20s 的歌）→ 不写
    {
        const { recorder, clock, events } = makeRecorder();
        recorder.handleMusicChanged(song("a", 20));
        recorder.handlePlayState(true);
        clock.advance(5_000);
        const event = await recorder.flush();
        assert.equal(event, null, "未达门限不写");
        assert.equal(events.length, 0);
    }

    // 12s：写 1 条，未完播
    {
        const { recorder, clock, events } = makeRecorder();
        recorder.handleMusicChanged(song("b", 20));
        recorder.handlePlayState(true);
        clock.advance(12_000);
        const event = await recorder.flush();
        assert.ok(event, "达门限应写一条");
        assert.equal(events.length, 1);
        assert.equal(event?.playedSec, 12);
        assert.equal(event?.completed, false, "12/20=0.6 < 0.9");
        assert.equal(event?.skipped, false, "0.6 不低于 0.3");
        assert.equal(event?.hour, new Date(clock.wall).getHours());
    }
});

test("[T43-4] 相邻两首间隔 14min → 同 sessionId；16min → 两个 sessionId", async () => {
    // 14min：同一会话
    {
        const { recorder, clock, events } = makeRecorder();
        // 第一首：播 30s（100s 的歌，门限 30s）
        recorder.handleMusicChanged(song("a", 100));
        recorder.handlePlayState(true);
        clock.advance(30_000);
        await recorder.flush();

        // 间隔 14min 后开第二首
        clock.advance(14 * 60_000);
        recorder.handleMusicChanged(song("b", 100));
        recorder.handlePlayState(true);
        clock.advance(30_000);
        await recorder.flush();

        assert.equal(events.length, 2);
        assert.equal(events[0].sessionId, events[1].sessionId, "14min ≤ 15min 视为同一口气");
    }

    // 16min：两个会话
    {
        const { recorder, clock, events } = makeRecorder();
        recorder.handleMusicChanged(song("a", 100));
        recorder.handlePlayState(true);
        clock.advance(30_000);
        await recorder.flush();

        clock.advance(16 * 60_000);
        recorder.handleMusicChanged(song("b", 100));
        recorder.handlePlayState(true);
        clock.advance(30_000);
        await recorder.flush();

        assert.equal(events.length, 2);
        assert.notEqual(events[0].sessionId, events[1].sessionId, "16min > 15min 应换会话");
    }
});

test("[T43] 完播：played ≥ 90% → completed=true（且 skipped=false）", async () => {
    const { recorder, clock, events } = makeRecorder();
    recorder.handleMusicChanged(song("c", 20));
    recorder.handlePlayState(true);
    clock.advance(18_000); // 90%
    await recorder.flush();
    assert.equal(events[0].completed, true);
    assert.equal(events[0].skipped, false);
});

test("[T43] 切走：播 30s / 时长 200s → skipped=true（比例 < 0.3 且 ≥ 10s）", async () => {
    const { recorder, clock, events } = makeRecorder();
    recorder.handleMusicChanged(song("d", 200)); // 门限 = min(30s, 100s) = 30s
    recorder.handlePlayState(true);
    clock.advance(30_000);
    await recorder.flush();
    assert.equal(events[0].completed, false, "30/200 < 0.9");
    assert.equal(events[0].skipped, true, "30/200 = 0.15 < 0.3 且 ≥ 10s");
});

test("[T43] 暂停不计入事件时长：播 20s → 暂停 30min → 再播 15s，playedSec=35", async () => {
    const { recorder, clock, events } = makeRecorder();
    recorder.handleMusicChanged(song("e", 300)); // 门限 min(30s,150s)=30s
    recorder.handlePlayState(true);
    clock.advance(20_000);
    recorder.handlePlayState(false); // 暂停
    clock.advance(30 * 60_000); // 暂停 30min
    recorder.handlePlayState(true); // 继续
    clock.advance(15_000);
    const event = await recorder.flush();

    assert.equal(events.length, 1);
    assert.equal(event?.playedSec, 35, "只算播放态 20+15，暂停的 30min 不算");
});

test("[T43] firstSeen 只写一次：重复播放同一首不覆盖 firstPlayedAt", async () => {
    const { recorder, clock, firstSeen } = makeRecorder();
    recorder.handleMusicChanged(song("f", 100));
    recorder.handlePlayState(true);
    clock.advance(30_000);
    await recorder.flush();
    const firstAt = firstSeen.get("wy:f");

    clock.advance(60 * 60_000);
    recorder.handleMusicChanged(song("f", 100));
    recorder.handlePlayState(true);
    clock.advance(30_000);
    await recorder.flush();

    assert.equal(firstSeen.get("wy:f"), firstAt, "二次播放不能覆盖首次时间");
});

test("[T43-5] 「清空播放历史」不动 playEvents（recently-playlist 模块不含写事件）", () => {
    const source = fs.readFileSync(
        path.join(process.cwd(), "src/renderer/core/recently-playlist/index.ts"),
        "utf-8",
    );
    // 只认「真的写库」的代码形态；注释里提到 playEvents 是允许的（说明设计意图）
    assert.equal(source.includes("musicSheetDB"), false, "最近播放只走 userPreference，不碰主库");
    assert.equal(
        /playEvents\s*\.\s*(put|add|bulkPut|delete|clear|where)/.test(source),
        false,
        "清空播放历史不许写/删 playEvents",
    );
    console.log("  ✓ recently-playlist 与 playEvents 无写耦合（清空只清 recentlyPlayList）");
});

test("[BUG-回响3倍] 真实事件级联：三次同步 flush → 只写 1 条事件", async () => {
    const { recorder, clock, events, calls } = makeRecorder();
    recorder.handleMusicChanged(song("cascade", 100)); // 门限 min(30s, 50s) = 30s
    recorder.handlePlayState(true);
    clock.advance(40_000);
    // audio.onended 先把 playerState 置 Paused，再回调 onEnded 派发 PlayEventFlush
    recorder.handlePlayState(false);

    // 真实级联（同一个同步栈）：onEnded 的 PlayEventFlush → setCurrentMusic 的
    // PlayEventFlush → MusicChanged 订阅里的 flush。三次都在第一个 await 之前执行。
    const first = recorder.flush();
    const second = recorder.flush();
    const third = recorder.flush();
    // 切歌紧随其后：播放器先派发 PlayEventFlush，再派发 MusicChanged
    recorder.handleMusicChanged(song("next", 100));

    const results = await Promise.all([first, second, third]);

    assert.equal(events.length, 1, "同一段播放最多写 1 条事件（不是 3 条）");
    assert.equal(calls.addPlayEvent, 1, "写库端口只被调用一次");
    assert.ok(results[0], "首次 flush 应返回写入的事件");
    assert.equal(results[0]?.playedSec, 40);
    assert.equal(results[0]?.startedAt, 1_700_000_000_000);
    // 三条重复行的特征：startedAt / playedSec 完全相同，仅 id 不同
    assert.equal(events.filter((event) => event.startedAt === 1_700_000_000_000 && event.playedSec === 40).length, 1);
    assert.equal(results[1], results[0], "重入的 flush 复用同一结算结果，不另写一条");
    assert.equal(results[2], results[0], "第三次 flush 同样复用");
});

test("[BUG-回响3倍] 单曲循环：只靠 StateChanged(Playing) 重新走表 → 两次结算写出 2 条", async () => {
    const { recorder, clock, events } = makeRecorder();
    recorder.handleMusicChanged(song("loop", 40)); // 门限 min(30s, 20s) = 20s
    recorder.handlePlayState(true);

    clock.advance(40_000);
    recorder.handlePlayState(false); // audio.onended 先置 Paused
    const firstEvent = await recorder.flush();
    assert.ok(firstEvent, "第一段应写出事件");

    // RepeatMode.Loop 自然播完后不会发 MusicChanged，只再发 StateChanged(Playing)
    recorder.handlePlayState(true);
    clock.advance(40_000);
    recorder.handlePlayState(false);
    const secondEvent = await recorder.flush();

    assert.equal(events.length, 2, "单曲循环的第二段不能被重入保护永久锁死");
    assert.ok(secondEvent);
    assert.equal(secondEvent?.playedSec, 40);
    assert.notEqual(
        secondEvent?.startedAt,
        firstEvent?.startedAt,
        "真实两段播放 startedAt 必然不同，不会被去重口径误合并",
    );
});
