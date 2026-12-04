/**
 * @file renderer/core/folia/__tests__/library-publish.test.ts
 * @description 「曲库快照要不要通知 Folia 刷新」的裁决单测（`core/folia/library-publish.ts`）。
 *
 * 守的是 QA 在 `latePublishToken` 里找到的**中等竞态**（症状与缺陷 A 同类：数据到了、
 * 页面不知道，用户眼前的书库仍只有本地歌单）：
 *
 * ```
 * t=0.0  gen1（token=1）：1.2s 没等到虚拟歌单 → 先推「只有本地歌单」，不通知
 * t=4.8  gen2（token=2）：预算截止 6.0s
 * t=5.0  虚拟歌单落地 → gen2 在预算内拿到（不触发 onLate）→ 推完整快照
 *        gen1 的 onLate 同时触发，被 token(1)!==最新(2) 抑制
 * → 一次通知都没发
 * ```
 *
 * 修法：把「要不要通知」从「哪一代负责」解耦，改按**歌单 id 集合的差**判定。
 *
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/library-publish.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    createGenerationGuard,
    createPlaylistIdTracker,
    decideLibraryPublishRefresh,
    playlistIdsOf,
} from "../library-publish";

/** 首屏那 5 张本地歌单（真机日志：`曲库快照已推送：5 张歌单 / 2016 首歌`） */
const LOCAL_IDS = ["pl:fav", "pl:local", "pl:sub", "pl:agg", "pl:recent"];

/** 虚拟歌单迟到后多出来的两张 */
const VIRTUAL_IDS = ["pl:daily", "pl:shuffle"];

/**
 * 造一份快照（只带判据用到的 playlists）。
 *
 * @param ids 歌单 id
 * @returns 快照
 */
function snapshotOf(ids: readonly string[]) {
    return { playlists: ids.map((id) => ({ id, name: id, songIds: [] })) };
}

test("首次推送不通知（没有基线，谈不上「新增」）", () => {
    const tracker = createPlaylistIdTracker();
    const decision = decideLibraryPublishRefresh({ snapshot: snapshotOf(LOCAL_IDS), tracker });

    assert.equal(decision.refresh, false);
    assert.deepEqual(decision.newPlaylistIds, []);
    assert.deepEqual(decision.playlistIds, LOCAL_IDS);
});

test("5 张 → 7 张：出现新 id，通知一次，且新增 id 就是那两张", () => {
    const tracker = createPlaylistIdTracker();
    decideLibraryPublishRefresh({ snapshot: snapshotOf(LOCAL_IDS), tracker });

    const decision = decideLibraryPublishRefresh({
        snapshot: snapshotOf([...LOCAL_IDS, ...VIRTUAL_IDS]),
        tracker,
    });

    assert.equal(decision.refresh, true);
    assert.deepEqual(decision.newPlaylistIds.sort(), [...VIRTUAL_IDS].sort());
});

test("同样的 7 张再推一次：不通知（内容没变，别和 Folia 自己的刷新打架）", () => {
    const tracker = createPlaylistIdTracker();
    decideLibraryPublishRefresh({ snapshot: snapshotOf(LOCAL_IDS), tracker });
    const first = decideLibraryPublishRefresh({
        snapshot: snapshotOf([...LOCAL_IDS, ...VIRTUAL_IDS]),
        tracker,
    });
    const second = decideLibraryPublishRefresh({
        snapshot: snapshotOf([...LOCAL_IDS, ...VIRTUAL_IDS]),
        tracker,
    });

    assert.equal(first.refresh, true);
    assert.equal(second.refresh, false);
    assert.deepEqual(second.newPlaylistIds, []);
});

test("歌单变少（7 → 5）不通知：页面上没有「新东西」要看", () => {
    const tracker = createPlaylistIdTracker();
    decideLibraryPublishRefresh({ snapshot: snapshotOf([...LOCAL_IDS, ...VIRTUAL_IDS]), tracker });

    const decision = decideLibraryPublishRefresh({ snapshot: snapshotOf(LOCAL_IDS), tracker });

    assert.equal(decision.refresh, false);
});

test("力通知开关：内容没变也能要求通知（手动刷新后重推用）", () => {
    const tracker = createPlaylistIdTracker();
    decideLibraryPublishRefresh({ snapshot: snapshotOf(LOCAL_IDS), tracker });

    const decision = decideLibraryPublishRefresh({
        snapshot: snapshotOf(LOCAL_IDS),
        tracker,
        forceRefresh: true,
    });

    assert.equal(decision.refresh, true);
});

test("「上次是 0 张」不能当判据：首屏本来就有 5 张本地歌单", () => {
    const tracker = createPlaylistIdTracker();
    const first = decideLibraryPublishRefresh({ snapshot: snapshotOf(LOCAL_IDS), tracker });

    assert.equal(first.playlistIds.length, 5);
    assert.equal(first.refresh, false, "首次推送不该通知（此时资料库通常还没打开）");
});

test("race 回归：gen2 预算内拿到虚拟歌单 + gen1 的 onLate 被代数抑制 → 仍恰好通知一次", () => {
    /**
     * 这段按生产代码的组装方式跑：`createGenerationGuard` 对应
     * `latePublishGeneration`，`createPlaylistIdTracker` 对应 `publishedPlaylistIds`，
     * 「推送」就是 `decideLibraryPublishRefresh` + 记录一次 refreshFolia。
     */
    const guard = createGenerationGuard();
    const tracker = createPlaylistIdTracker();
    const emissions: Array<{ ids: string[]; refresh: boolean }> = [];
    const emit = (snapshot: ReturnType<typeof snapshotOf>): void => {
        const decision = decideLibraryPublishRefresh({ snapshot, tracker });
        emissions.push({ ids: decision.playlistIds, refresh: decision.refresh });
    };

    /** t=0：gen1 开自己的一代，1.2s 预算内没等到虚拟歌单 → 先推本地 5 张 */
    const gen1 = guard.next();
    emit(snapshotOf(LOCAL_IDS));

    /** t=4.8：gen2 开新一代（预算截止 6.0s） */
    const gen2 = guard.next();

    /** t=5.0：虚拟歌单落地，gen2 在预算内拿到 → 推完整 7 张（这是唯一该通知的一次） */
    emit(snapshotOf([...LOCAL_IDS, ...VIRTUAL_IDS]));

    /** 同一刻 gen1 的 onLate 触发，但代数已过期 → 只抑制「重复推送」 */
    if (guard.isCurrent(gen1)) {
        emit(snapshotOf([...LOCAL_IDS, ...VIRTUAL_IDS]));
    }

    assert.equal(guard.isCurrent(gen1), false, "gen1 已经过期");
    assert.equal(guard.isCurrent(gen2), true);
    assert.equal(emissions.length, 2, "过期代的重复推送必须被抑制");
    assert.equal(
        emissions.filter((item) => item.refresh).length,
        1,
        "必须**恰好一次**通知，且是包含新增歌单 id 的那一次",
    );
    assert.equal(emissions[1].refresh, true);
    assert.deepEqual(emissions[1].ids, [...LOCAL_IDS, ...VIRTUAL_IDS]);
});

test("race 回归（另一种时序）：两代都超预算，只有最新一代补推且通知一次", () => {
    const guard = createGenerationGuard();
    const tracker = createPlaylistIdTracker();
    let refreshes = 0;
    const emit = (ids: readonly string[]): void => {
        if (decideLibraryPublishRefresh({ snapshot: snapshotOf(ids), tracker }).refresh) {
            refreshes += 1;
        }
    };

    const gen1 = guard.next();
    emit(LOCAL_IDS);
    const gen2 = guard.next();
    emit(LOCAL_IDS);

    /** 虚拟歌单落地：两代的 onLate 都会触发，只有最新一代真的推 */
    for (const gen of [gen1, gen2]) {
        if (guard.isCurrent(gen)) {
            emit([...LOCAL_IDS, ...VIRTUAL_IDS]);
        }
    }

    assert.equal(refreshes, 1, "只通知一次");
});

test("playlistIdsOf：过滤空 id / 非字符串 / 重复，脏数据不会伪造「新增」", () => {
    const ids = playlistIdsOf({
        playlists: [
            { id: "pl:a" },
            { id: "  pl:a  " },
            { id: "" },
            { id: null },
            { id: 123 },
            {},
            { id: "pl:b" },
        ],
    });

    assert.deepEqual(ids, ["pl:a", "pl:b"]);
    assert.deepEqual(playlistIdsOf(null), []);
    assert.deepEqual(playlistIdsOf({}), []);
});
