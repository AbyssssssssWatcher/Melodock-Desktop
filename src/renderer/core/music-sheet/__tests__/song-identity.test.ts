/**
 * @file 无界口径「同一首歌」身份与跨平台去重单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/song-identity.test.ts`
 *
 * 覆盖 `getSongIdentity` / `dedupeBySongIdentity`（与 `dedupeByNormKey` 并存的新口径）。
 * 全部离线纯计算，不碰 DB / 网络。
 *
 * 口径来源：无界音乐逆向结论
 * `music-free/app-rea/outs/04_report/04_歌单广场·评论·音质·聚合歌单.md` §4.3 / §4.4 / §4.5。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    AGGREGATE_PREFER_PLATFORMS,
    dedupeBySongIdentity,
    getSongIdentity,
    mergeAggregateMusicList,
} from "../aggregate-dedupe";

interface ITestSong {
    platform: string;
    id: string;
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
}

/** 造一首歌 */
function song(overrides: Partial<ITestSong> = {}): ITestSong {
    return {
        platform: overrides.platform ?? "wy",
        id: overrides.id ?? "1",
        title: overrides.title ?? "晴天",
        artist: overrides.artist ?? "周杰伦",
        album: overrides.album,
        duration: overrides.duration,
    };
}

// ──────────────────────────────────────────────────────────────────────────
// 1. getSongIdentity 的键形状
// ──────────────────────────────────────────────────────────────────────────

test("键形状：专辑优先 → `名|歌手|专辑`，不含 platform", () => {
    const identity = getSongIdentity(
        song({ title: "晴天", artist: "周杰伦", album: "叶惠美", duration: 269 }),
    );
    assert.equal(identity, "晴天|周杰伦|叶惠美");
    assert.ok(!identity.includes("wy"), "键里不能出现平台标识");
});

test("键形状：专辑缺失 → `名|歌手||时长秒`（时长兜底这一维不能丢）", () => {
    const identity = getSongIdentity(
        song({ title: "晴天", artist: "周杰伦", duration: 269 }),
    );
    assert.equal(identity, "晴天|周杰伦||269");
});

test("键形状：专辑是纯空白 → 视为缺失，走时长兜底", () => {
    assert.equal(
        getSongIdentity(song({ album: "   ", duration: 200 })),
        "晴天|周杰伦||200",
    );
});

test("键形状：取不到时长 → 记 0（不抛错、不产生 undefined 文本）", () => {
    assert.equal(getSongIdentity(song()), "晴天|周杰伦||0");
    assert.equal(
        getSongIdentity(song({ duration: Number.NaN })),
        "晴天|周杰伦||0",
    );
    assert.equal(getSongIdentity(song({ duration: 0 })), "晴天|周杰伦||0");
});

test("键形状：歌名与歌手都空 → 空串（调用方据此不合并）", () => {
    assert.equal(getSongIdentity(song({ title: "", artist: "" })), "");
    assert.equal(getSongIdentity(song({ title: "   ", artist: "\u3000" })), "");
    assert.equal(
        getSongIdentity(song({ title: "", artist: "", album: "叶惠美" })),
        "",
        "只有专辑名不构成身份 —— 同专辑的不同曲目会被误合并",
    );
});

test("归一：只有歌名（歌手空）也算有身份，不返回空串", () => {
    assert.equal(getSongIdentity(song({ title: "晴天", artist: "" })), "晴天|||0");
});

// ──────────────────────────────────────────────────────────────────────────
// 2. norm 的力度：只做 trim + 空白压缩 + 小写
// ──────────────────────────────────────────────────────────────────────────

test("归一：多余空格 / 全角空格 / 大小写不同 → 同一首", () => {
    const base = song({
        platform: "wy",
        title: "Bohemian Rhapsody",
        artist: "Queen",
        album: "A Night At The Opera",
    });
    const messy = song({
        platform: "tx",
        id: "tx-1",
        title: "  bohemian   rhapsody ",
        artist: "queen\u3000",
        album: "\u3000A NIGHT AT THE OPERA  ",
    });

    assert.equal(
        getSongIdentity(base),
        getSongIdentity(messy),
        "空白压缩 + 小写应把两条收成同一个键",
    );
    assert.equal(dedupeBySongIdentity([base, messy]).length, 1);
});

test("归一：全角空格与多个半角空格等价", () => {
    assert.equal(
        getSongIdentity(song({ title: "A\u3000\u3000B" })),
        getSongIdentity(song({ title: "A  B" })),
    );
});

test("⚠️ 归一：歌名多一个符号 → 判为不同（无界也不合并）", () => {
    // 无界只做 trim/压缩/小写，不删标点。用户那 576 首是人工清理过标点差异的结果，
    // 我们不能靠「删标点」凑数字，否则会误合并 `Song` / `Song!` 这类真实不同的曲目。
    const plain = song({ platform: "wy", title: "Song", artist: "X", album: "A" });
    const bang = song({ platform: "tx", id: "2", title: "Song!", artist: "X", album: "A" });

    assert.notEqual(getSongIdentity(plain), getSongIdentity(bang));
    assert.equal(dedupeBySongIdentity([plain, bang]).length, 2);
});

test("⚠️ 归一：括号版本信息不删（`(Live)` 与 `(Remastered)` 判为不同）", () => {
    const live = song({ title: "晴天 (Live)", album: "叶惠美" });
    const studio = song({ platform: "tx", id: "2", title: "晴天", album: "叶惠美" });
    assert.equal(dedupeBySongIdentity([live, studio]).length, 2);
});

// ──────────────────────────────────────────────────────────────────────────
// 3. 跨平台合并（核心需求）
// ──────────────────────────────────────────────────────────────────────────

test("跨平台同曲：wy / tx / qishui 各一条 → 去重后 1 条", () => {
    const merged = dedupeBySongIdentity([
        song({ platform: "wy", id: "wy-1", title: "晴天", artist: "周杰伦", album: "叶惠美" }),
        song({ platform: "tx", id: "tx-1", title: "晴天", artist: "周杰伦", album: "叶惠美" }),
        song({ platform: "qishui", id: "qs-1", title: "晴天", artist: "周杰伦", album: "叶惠美" }),
    ]);

    assert.equal(merged.length, 1);
    assert.equal(merged[0].platform, "wy", "不传 preferPlatforms 时保留首次出现");
    assert.equal(merged[0].id, "wy-1");
});

test("专辑不同 → 2 条（无界 §4.5：同曲不同专辑不合并）", () => {
    const merged = dedupeBySongIdentity([
        song({ platform: "wy", id: "wy-1", album: "叶惠美" }),
        song({ platform: "tx", id: "tx-1", album: "十一月的萧邦" }),
    ]);
    assert.equal(merged.length, 2);
});

test("专辑缺失 → 时长相同合并成 1 条", () => {
    const merged = dedupeBySongIdentity([
        song({ platform: "wy", id: "wy-1", album: undefined, duration: 269 }),
        song({ platform: "tx", id: "tx-1", album: undefined, duration: 269 }),
    ]);
    assert.equal(merged.length, 1);
});

test("专辑缺失 → 时长差 3 秒判为 2 条", () => {
    const merged = dedupeBySongIdentity([
        song({ platform: "wy", id: "wy-1", album: undefined, duration: 269 }),
        song({ platform: "tx", id: "tx-1", album: undefined, duration: 272 }),
    ]);
    assert.equal(merged.length, 2);
});

test("一边有专辑、一边没有 → 不合并（键形状不同，保守处理）", () => {
    const merged = dedupeBySongIdentity([
        song({ platform: "wy", id: "wy-1", album: "叶惠美", duration: 269 }),
        song({ platform: "tx", id: "tx-1", album: undefined, duration: 269 }),
    ]);
    assert.equal(merged.length, 2);
});

test("空身份条目原样保留、不参与合并", () => {
    const unknownA = song({ platform: "wy", id: "a", title: "", artist: "", album: undefined });
    const unknownB = song({ platform: "tx", id: "b", title: "", artist: "", album: undefined });
    const merged = dedupeBySongIdentity([unknownA, unknownB]);

    assert.equal(merged.length, 2, "两条都没身份信息 → 不敢合并");
    assert.equal(merged[0].id, "a");
    assert.equal(merged[1].id, "b");
});

test("同平台同曲也合并（口径是「按身份」，不是「按身份+平台」）", () => {
    const merged = dedupeBySongIdentity([
        song({ platform: "wy", id: "wy-1", album: "叶惠美" }),
        song({ platform: "wy", id: "wy-2", album: "叶惠美" }),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].id, "wy-1");
});

// ──────────────────────────────────────────────────────────────────────────
// 4. preferPlatforms：只换「留哪一条」，不改条数
// ──────────────────────────────────────────────────────────────────────────

test("preferPlatforms 生效：同身份有 wy 和 qishui 两条 → 保留 wy", () => {
    const merged = dedupeBySongIdentity(
        [
            song({ platform: "qishui", id: "qs-1", album: "叶惠美" }),
            song({ platform: "wy", id: "wy-1", album: "叶惠美" }),
        ],
        { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
    );

    assert.equal(merged.length, 1, "数量不变");
    assert.equal(merged[0].platform, "wy");
    assert.equal(merged[0].id, "wy-1");
});

test("preferPlatforms 不止生效于首条：后面的更优先条目会顶上来", () => {
    const merged = dedupeBySongIdentity(
        [
            song({ platform: "kg", id: "kg-1", album: "叶惠美" }),
            song({ platform: "tx", id: "tx-1", album: "叶惠美" }),
            song({ platform: "wy", id: "wy-1", album: "叶惠美" }),
        ],
        { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0].platform, "wy", "wy 排最前，最终代表项是 wy");
});

test("preferPlatforms：已在最优先位置时不替换（代表项 id 保持第一条）", () => {
    const merged = dedupeBySongIdentity(
        [
            song({ platform: "wy", id: "wy-first", album: "叶惠美" }),
            song({ platform: "wy", id: "wy-second", album: "叶惠美" }),
        ],
        { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0].id, "wy-first", "同优先级保留首次出现");
});

test("preferPlatforms：不在列表里的平台排最后 → 有列表内平台时让它顶上", () => {
    const merged = dedupeBySongIdentity(
        [
            song({ platform: "plugin-x", id: "x-1", album: "叶惠美" }),
            song({ platform: "am", id: "am-1", album: "叶惠美" }),
        ],
        { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0].platform, "am");
});

test("preferPlatforms 不影响不同曲目的条数", () => {
    const result = dedupeBySongIdentity(
        [
            song({ platform: "wy", id: "1", title: "A", artist: "X", album: "E" }),
            song({ platform: "tx", id: "2", title: "B", artist: "X", album: "E" }),
            song({ platform: "qishui", id: "3", title: "C", artist: "X", album: "E" }),
        ],
        { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
    );
    assert.equal(result.length, 3);
});

// ──────────────────────────────────────────────────────────────────────────
// 5. 顺序与不可变性
// ──────────────────────────────────────────────────────────────────────────

test("顺序：代表项占据该身份「首次出现」的位置", () => {
    const a = song({ platform: "wy", id: "a", title: "A", artist: "X", album: "E1" });
    const b = song({ platform: "tx", id: "b", title: "B", artist: "X", album: "E2" });
    const aDuplicate = song({
        platform: "kg",
        id: "a-dup",
        title: "A",
        artist: "X",
        album: "E1",
    });

    const merged = dedupeBySongIdentity(
        [a, b, aDuplicate],
        { preferPlatforms: AGGREGATE_PREFER_PLATFORMS },
    );

    assert.equal(merged.length, 2, "A 的重复项被拦掉");
    assert.equal(merged[0].id, "a", "A 仍在第 1 位（kg 优先级低于 wy，不替换）");
    assert.equal(merged[1].id, "b", "B 仍在第 2 位，位置不被挤动");
});

test("不修改入参，且返回新数组", () => {
    const input: ITestSong[] = [
        song({ platform: "wy", id: "1", album: "E" }),
        song({ platform: "tx", id: "2", album: "E" }),
    ];
    const snapshot = input.map((item) => item.id);

    const merged = dedupeBySongIdentity(input, {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.notEqual(merged, input, "返回新数组");
    assert.deepEqual(
        input.map((item) => item.id),
        snapshot,
        "入参顺序与内容不得被改写",
    );
    assert.equal(input.length, 2);
});

test("元素是原对象引用（不克隆，不能丢 $$ 字段）", () => {
    const first = song({ platform: "wy", id: "1", album: "E" });
    const merged = dedupeBySongIdentity([first]);
    assert.equal(merged[0], first);
});

// ──────────────────────────────────────────────────────────────────────────
// 6. 端到端：用户场景（三平台歌单合并）
// ──────────────────────────────────────────────────────────────────────────

test("端到端：三平台各 100 首、两两重合 60 首 → 明显小于三份之和", () => {
    const make = (platform: string, offset: number) =>
        Array.from({ length: 100 }, (_, index) =>
            song({
                platform,
                id: `${platform}-${index}`,
                title: `曲目 ${index + offset}`,
                artist: `歌手 ${(index + offset) % 10}`,
                album: `专辑 ${(index + offset) % 13}`,
            }),
        );

    // 三个歌单的曲目区间互相重叠，模拟「同一批歌反复出现在不同平台」
    const wyList = make("wy", 0);
    const txList = make("tx", 20);
    const qishuiList = make("qishui", 40);

    const before = wyList.length + txList.length + qishuiList.length;
    const merged = dedupeBySongIdentity([...wyList, ...txList, ...qishuiList], {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.equal(before, 300);
    // 曲目区间 [0,100) ∪ [20,120) ∪ [40,140)，每个曲目再除以 13 张专辑的键冲突
    assert.ok(merged.length < before, `去重后 ${merged.length} 应小于 ${before}`);
    assert.ok(merged.length >= 100, `去重后 ${merged.length} 不应少于单份歌单规模`);
    assert.equal(
        new Set(merged.map((item) => getSongIdentity(item))).size,
        merged.length,
        "输出里任两项身份键都必须不同",
    );
});

test("端到端：同一首歌在 3 个平台都出现 → 只保留 1 条且来自最优先平台", () => {
    const picks = ["qishui", "kg", "wy"].map((platform) =>
        song({ platform, id: `${platform}-1`, title: "夜曲", artist: "周杰伦", album: "十一月的萧邦" }),
    );

    const merged = dedupeBySongIdentity(picks, {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.equal(merged.length, 1);
    assert.equal(merged[0].platform, "wy");
});

// ──────────────────────────────────────────────────────────────────────────
// 7. 水合自检（mergeAggregateMusicList）—— 防「空壳输入静默全量保留」
// ──────────────────────────────────────────────────────────────────────────

/**
 * 造 thin refs：库里 `IDBMusicSheetItem.musicList` 的真实形态，只有 platform + id。
 */
function thinRef(platform: string, index: number) {
    return { platform, id: `${platform}-${index}` };
}

test("⚠️ 空壳输入（只有 {platform,id}）必须报 hydrated=false，不能静默全量保留", () => {
    // 用户报的现象：三个歌单 777 首聚合后还是 777 首。
    // 根因就是调用方把 useAllSheets()[].musicList（thin refs）直接喂进来。
    const thinRefs = [
        ...Array.from({ length: 300 }, (_, index) => thinRef("wy", index)),
        ...Array.from({ length: 300 }, (_, index) => thinRef("tx", index)),
        ...Array.from({ length: 177 }, (_, index) => thinRef("qishui", index)),
    ];

    const result = mergeAggregateMusicList(thinRefs, {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.equal(result.total, 777);
    assert.equal(result.musicList.length, 777, "空身份按设计不合并 → 一首都没少");
    assert.equal(result.merged, 0);
    assert.equal(result.unmergeable, 777);
    assert.equal(
        result.hydrated,
        false,
        "必须明确报「未水合」，否则调用方会以为去重已经生效",
    );
});

test("水合后的完整输入：hydrated=true 且真的合并掉重复", () => {
    // 三份歌单各 259 首，曲目区间重叠（模拟 wy/tx/qishui 同一批歌）
    const make = (platform: string, offset: number) =>
        Array.from({ length: 259 }, (_, index) =>
            song({
                platform,
                id: `${platform}-${index}`,
                title: `曲目 ${index + offset}`,
                artist: `歌手 ${(index + offset) % 40}`,
                album: `专辑 ${(index + offset) % 60}`,
            }),
        );

    const songs = [...make("wy", 0), ...make("tx", 100), ...make("qishui", 200)];
    const result = mergeAggregateMusicList(songs, {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.equal(result.total, 777);
    assert.ok(result.merged > 0, `应合并掉重复，实际 merged=${result.merged}`);
    assert.equal(result.unmergeable, 0);
    assert.equal(result.hydrated, true);
    assert.equal(
        result.musicList.length,
        result.total - result.merged,
        "merged 口径 = 输入数 - 输出数",
    );
});

test("水合后偶发几条空身份 → 仍在容忍范围内，不误报", () => {
    const songs = [
        ...Array.from({ length: 200 }, (_, index) =>
            song({ platform: "wy", id: `wy-${index}`, title: `曲目 ${index}` }),
        ),
        // 3 条脏数据（歌名歌手都空）
        { platform: "wy", id: "bad-1", title: "", artist: "" },
        { platform: "tx", id: "bad-2", title: "  ", artist: "" },
        { platform: "qishui", id: "bad-3" },
    ];

    const result = mergeAggregateMusicList(songs);

    assert.equal(result.total, 203);
    assert.equal(result.unmergeable, 3);
    assert.equal(result.hydrated, true, "3/203 远低于 5% 容忍度");
});

test("容忍度可覆盖：把阈值调到 0 → 任何空身份都报未水合", () => {
    const songs = [
        ...Array.from({ length: 100 }, (_, index) =>
            song({ platform: "wy", id: `wy-${index}`, title: `曲目 ${index}` }),
        ),
        { platform: "wy", id: "bad", title: "", artist: "" },
    ];

    // 1/101 ≈ 0.99% ≤ 默认 5% → 正常
    assert.equal(mergeAggregateMusicList(songs).hydrated, true);
    assert.equal(
        mergeAggregateMusicList(songs, { unhydratedRatioTolerance: 0 }).hydrated,
        false,
    );
});

test("空输入 → hydrated=true、total=0（不能因为除零报未水合）", () => {
    const result = mergeAggregateMusicList([] as ITestSong[]);
    assert.equal(result.total, 0);
    assert.equal(result.musicList.length, 0);
    assert.equal(result.hydrated, true);
});

test("mergeAggregateMusicList 与 dedupeBySongIdentity 同口径（没有第二套规则）", () => {
    const songs = [
        song({ platform: "wy", id: "1", album: "E" }),
        song({ platform: "tx", id: "2", album: "E" }),
        song({ platform: "qishui", id: "3", album: "OTHER" }),
    ];
    const options = { preferPlatforms: AGGREGATE_PREFER_PLATFORMS };

    assert.deepEqual(
        mergeAggregateMusicList(songs, options).musicList.map((item) => item.id),
        dedupeBySongIdentity(songs, options).map((item) => item.id),
    );
});

test("mergeAggregateMusicList 会过滤掉 undefined 项（下游 musicStore 漏行）", () => {
    const withHole = [
        song({ platform: "wy", id: "1", album: "E" }),
        undefined as unknown as ITestSong,
        song({ platform: "tx", id: "2", album: "OTHER" }),
    ];

    const result = mergeAggregateMusicList(withHole);
    assert.equal(result.total, 2, "undefined 不计入 total");
    assert.equal(result.musicList.length, 2);
});
