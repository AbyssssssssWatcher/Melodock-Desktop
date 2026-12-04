/**
 * @file 聚合归一化去重单测（T39 纯函数部分）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/aggregate-dedupe.test.ts`
 *
 * 全部离线纯计算，不碰 DB / 网络，整轮 < 1s。
 *
 * 覆盖 T39 验收 1 / 验收 4（双断言）+ team-lead 追加的「跨平台不删条目」边界。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    dedupeByNormKey,
    getDedupeKey,
    getStrictKey,
    getDisplayGroupKey,
    isSameSongIgnoringPlatform,
    getNormKey,
} from "../aggregate-dedupe";
import { getNormKey as sharedGetNormKey } from "@shared/platform-adapter/main/normalize";

/** 造一首歌 */
function song(overrides: Partial<{
    platform: string;
    id: string;
    title: string;
    artist: string;
    album: string;
}> = {}) {
    return {
        platform: overrides.platform ?? "wy",
        id: overrides.id ?? "1",
        title: overrides.title ?? "晴天",
        artist: overrides.artist ?? "周杰伦",
        album: overrides.album,
    };
}

/** 造 n 首「歌名/歌手各不相同」的歌 */
function makeUniqueSongs(n: number, platform: string, prefix: string) {
    return Array.from({ length: n }, (_, index) =>
        song({
            platform,
            id: `${prefix}-${index}`,
            title: `${prefix} 歌名 ${index}`,
            artist: `${prefix} 歌手 ${index % 7}`,
        }),
    );
}

// ──────────────────────────────────────────────────────────────────────────

test("0. 归一化实现是 import 来的，不是复制品（同一个函数引用）", () => {
    assert.equal(
        getNormKey,
        sharedGetNormKey,
        "必须与 platform-adapter/normalize 是同一个函数，不能本地复制一份实现",
    );
    console.log("  \u2713 [0] getNormKey 与 platform-adapter/normalize 同一引用");
});

test("1. 源 A 100 首 + 源 B 100 首 + 交集 40 首 → 输出 160 条，且 normKey 两两不等", () => {
    // 富途：同平台（wy）的两个歌单，40 首重合
    const common = Array.from({ length: 40 }, (_, index) =>
        song({ platform: "wy", id: `c-${index}`, title: `共同 ${index}`, artist: `歌手 ${index % 5}` }),
    );
    const onlyA = Array.from({ length: 60 }, (_, index) =>
        song({ platform: "wy", id: `a-${index}`, title: `A 独有 ${index}`, artist: `A 歌手 ${index % 5}` }),
    );
    const onlyB = Array.from({ length: 60 }, (_, index) =>
        song({ platform: "wy", id: `b-${index}`, title: `B 独有 ${index}`, artist: `B 歌手 ${index % 5}` }),
    );

    const sourceA = [...common, ...onlyA];
    const sourceB = [...common, ...onlyB];
    assert.equal(sourceA.length, 100);
    assert.equal(sourceB.length, 100);

    const merged = dedupeByNormKey([...sourceA, ...sourceB]);
    assert.equal(merged.length, 160, "100 + 100 - 40 = 160");

    // 遍历：任两项 normKey 不相等（同平台输入下成立）
    const keys = merged.map((item) => getNormKey(item.title, item.artist));
    assert.equal(new Set(keys).size, keys.length, "同平台输入下，输出里任两项 normKey 必须不相等");

    // 代表项取「首次出现」：共同曲留在 A 的位置（id 以 c- 开头的那份被保留的其实是 sourceA 的对象）
    assert.deepEqual(
        merged.slice(0, 3).map((item) => item.id),
        ["c-0", "c-1", "c-2"],
    );
    // B 里那 40 份重复的没有被保留
    assert.equal(
        merged.filter((item) => String(item.id).startsWith("c-") && String(item.id).length <= 5).length,
        40,
    );
    // 入参没被改
    assert.equal(sourceA.length, 100);
    assert.equal(sourceB.length, 100);

    console.log(`  \u2713 [1] 100+100（交集 40）→ ${merged.length} 条，normKey 两两不等`);
});

test("2. 同名同歌手不同专辑：strict=false 合并成 1，strict=true 拆成 2（同一 fixture 双断言）", () => {
    const fixture = [
        song({ platform: "wy", id: "s1", title: "晴天", artist: "周杰伦", album: "叶惠美" }),
        song({ platform: "wy", id: "s2", title: "晴天", artist: "周杰伦", album: "十一月的萧邦" }),
    ];

    const loose = dedupeByNormKey(fixture, { strict: false });
    assert.equal(loose.length, 1, "非严格模式：专辑不参与，合并成 1");

    const strict = dedupeByNormKey(fixture, { strict: true });
    assert.equal(strict.length, 2, "严格模式：专辑参与，拆成 2");
    assert.deepEqual(
        strict.map((item) => item.id),
        ["s1", "s2"],
    );

    // 默认（不传 strict）等价于 strict=false
    assert.equal(dedupeByNormKey(fixture).length, 1);

    console.log("  \u2713 [2] strict=false → 1 条；strict=true → 2 条");
});

test("3. ★同曲不同平台：wy + kg 各一条 → 保留 2 条，platform / id 各自不变", () => {
    const wySong = song({ platform: "wy", id: "wy-186016", title: "晴天", artist: "周杰伦", album: "叶惠美" });
    const kgSong = song({ platform: "kg", id: "7251740620390DA2939069838804D0DA", title: "晴天", artist: "周杰伦", album: "叶惠美" });

    // 两条的 normKey 完全相同 —— 它们是同一首歌
    assert.equal(getNormKey(wySong.title, wySong.artist), getNormKey(kgSong.title, kgSong.artist));

    const merged = dedupeByNormKey([wySong, kgSong]);
    assert.equal(merged.length, 2, "跨平台不能删条目，否则换源链路拿不到对方平台的 id");

    // 引用不变（返回原对象，不是克隆）
    assert.equal(merged[0], wySong);
    assert.equal(merged[1], kgSong);
    // platform + id 都原样保留
    assert.deepEqual(
        merged.map((item) => `${item.platform}:${item.id}`),
        ["wy:wy-186016", "kg:7251740620390DA2939069838804D0DA"],
    );

    // strict 模式下同样保留两条
    assert.equal(dedupeByNormKey([wySong, kgSong], { strict: true }).length, 2, "strict 也不能跨平台删");

    console.log(
        `  \u2713 [3] 跨平台同曲 — 输入 2 → 输出 ${merged.length}：${merged.map((s) => `${s.platform}:${s.id}`).join(" | ")}`,
    );
});

test("4. 同一平台内的精确重复（同平台同曲出现两次）才真的合并", () => {
    const first = song({ platform: "wy", id: "dup-1", title: "晴天", artist: "周杰伦" });
    const second = song({ platform: "wy", id: "dup-2", title: "晴天", artist: "周杰伦" });
    const kgOne = song({ platform: "kg", id: "dup-kg", title: "晴天", artist: "周杰伦" });

    const merged = dedupeByNormKey([first, second, kgOne]);
    assert.equal(merged.length, 2, "wy 内部合 1，kg 那条保留");
    assert.equal(merged[0], first, "保留首次出现的那条");
    assert.equal(merged[1], kgOne);

    console.log("  \u2713 [4] 同平台重复 → 合并；跨平台 → 保留");
});

test("5. 专辑缺失 + strict=true → 按「名|歌手」合并（不因缺专辑就全不合并）", () => {
    const noAlbum = [
        song({ platform: "wy", id: "n1", title: "海阔天空", artist: "Beyond", album: undefined }),
        song({ platform: "wy", id: "n2", title: "海阔天空", artist: "Beyond", album: "" }),
        song({ platform: "wy", id: "n3", title: "海阔天空", artist: "Beyond", album: "   " }),
    ];
    const merged = dedupeByNormKey(noAlbum, { strict: true });
    assert.equal(merged.length, 1, "专辑缺失时退化成「名|歌手」，仍要合并");

    // 键里不能出现时长（跨平台时长常差 1–3 秒，塞进去会把一首判成两首）
    const key = getStrictKey("海阔天空", "Beyond", undefined);
    assert.equal(key, getNormKey("海阔天空", "Beyond"), "缺专辑时严格键必须等于普通键");
    assert.ok(!/\d{3}/.test(key.split("|")[2] ?? ""), "键里不能有第三段（时长）");

    // 一首有专辑、一首没有 → strict 模式下不合并（信息不对等，不敢断言同曲）
    const mixed = [
        song({ platform: "wy", id: "m1", title: "海阔天空", artist: "Beyond", album: "乐与怒" }),
        song({ platform: "wy", id: "m2", title: "海阔天空", artist: "Beyond", album: undefined }),
    ];
    assert.equal(dedupeByNormKey(mixed, { strict: true }).length, 2, "一边有专辑一边没有 → 严格模式分开");
    assert.equal(dedupeByNormKey(mixed, { strict: false }).length, 1, "非严格模式仍然合并");

    console.log("  \u2713 [5] 缺专辑 + strict → 退化为「名|歌手」；键里无时长");
});

test("6. 空歌手 / 无 title / 超长标题 / 空对象 都不崩", () => {
    const weird = [
        song({ platform: "wy", id: "e1", title: "纯音乐", artist: "" }),
        song({ platform: "wy", id: "e2", title: "纯音乐", artist: "" }), // 与 e1 同键 → 合并
        song({ platform: "wy", id: "e3", title: "", artist: "周杰伦" }),
        song({ platform: "wy", id: "e4", title: "", artist: "周杰伦" }), // 与 e3 同键 → 合并
        song({ platform: "wy", id: "e5", title: "长".repeat(2000), artist: "某歌手" }),
        {},
        { platform: "kg", id: "e6" },
    ];

    // 空身份（title 与 artist 都空）的两条：不敢合并，各自保留
    const merged = dedupeByNormKey(weird);
    assert.equal(merged.length, 5, "e1/e2 合并、e3/e4 合并，空身份两条各自保留");
    assert.deepEqual(
        merged.map((item) => (item as { id?: string }).id),
        ["e1", "e3", "e5", undefined, "e6"],
    );

    // 超长标题不崩且键可用
    assert.ok(getNormKey("长".repeat(2000), "某歌手").length > 0);

    console.log("  \u2713 [6] 空歌手 / 无 title / 2000 字标题 / 空对象 — 全部不崩");
});

test("7. 稳定顺序：输出顺序 = 首次出现顺序", () => {
    const input = [
        song({ platform: "wy", id: "o1", title: "B 歌", artist: "乙" }),
        song({ platform: "kg", id: "o2", title: "A 歌", artist: "甲" }),
        song({ platform: "wy", id: "o3", title: "B 歌", artist: "乙" }), // 与 o1 同平台同曲 → 去掉
        song({ platform: "tx", id: "o4", title: "C 歌", artist: "丙" }),
    ];
    const merged = dedupeByNormKey(input);
    assert.deepEqual(
        merged.map((item) => item.id),
        ["o1", "o2", "o4"],
        "顺序必须保持首次出现，不能因为分组而重排",
    );

    console.log("  \u2713 [7] 顺序稳定 — o1 → o2 → o4");
});

test("8. 纯函数：不修改入参、不改对象字段", () => {
    const input = [
        song({ platform: "wy", id: "p1", title: "晴天", artist: "周杰伦", album: "叶惠美" }),
        song({ platform: "wy", id: "p2", title: "晴天", artist: "周杰伦", album: "叶惠美" }),
    ];
    const snapshot = JSON.parse(JSON.stringify(input));
    dedupeByNormKey(input, { strict: true });
    assert.equal(input.length, 2, "入参数组长度不变");
    assert.deepEqual(input, snapshot, "入参对象字段不变");
    assert.notEqual(dedupeByNormKey(input), input, "返回新数组，不是入参本身");

    console.log("  \u2713 [8] 纯函数 — 零副作用");
});

test("9. getStrictKey / getDisplayGroupKey / isSameSongIgnoringPlatform 口径一致", () => {
    // 专辑归一：首尾空格 trim、连续空白压成一个、大小写折叠、全角转半角
    assert.equal(
        getStrictKey("晴天", "周杰伦", "  叶惠美  "),
        getStrictKey("晴天", "周杰伦", "叶惠美"),
        "首尾空格应 trim",
    );
    assert.equal(
        getStrictKey("晴天", "周杰伦", "叶   惠美"),
        getStrictKey("晴天", "周杰伦", "叶 惠美"),
        "连续空白应压成一个",
    );
    assert.equal(
        getStrictKey("晴天", "周杰伦", "ＡＢＢＥＹ　ＲＯＡＤ"),
        getStrictKey("晴天", "周杰伦", "abbey road"),
        "全角字母/全角空格/大小写应归一（NFKC + 小写）",
    );
    // 专辑的括号内容是版本信息，strict 模式故意保留（不删）
    assert.notEqual(
        getStrictKey("晴天", "周杰伦", "叶惠美"),
        getStrictKey("晴天", "周杰伦", "叶惠美 (Deluxe)"),
        "专辑的括号是版本信息，strict 模式必须区分",
    );
    // 歌手分隔符归一（`&` / `、` / `/` 等价）
    assert.equal(getStrictKey("歌", "A & B", "专辑"), getStrictKey("歌", "A/B", "专辑"));

    // 展示分组键：不分平台，用于 UI 把跨平台同曲收成一行
    assert.equal(
        getDisplayGroupKey("晴天", "周杰伦", "叶惠美", true),
        getStrictKey("晴天", "周杰伦", "叶惠美"),
    );
    assert.equal(getDisplayGroupKey("晴天", "周杰伦"), getNormKey("晴天", "周杰伦"));

    // 忽略平台的同曲判断
    assert.equal(
        isSameSongIgnoringPlatform(
            { platform: "wy", title: "晴天", artist: "周杰伦" },
            { platform: "kg", title: "晴天", artist: "周杰伦" },
        ),
        true,
    );
    assert.equal(
        isSameSongIgnoringPlatform(
            { platform: "wy", title: "晴天", artist: "周杰伦" },
            { platform: "wy", title: "晴天", artist: "陈奕迅" },
        ),
        false,
    );

    // getDedupeKey 与两个键函数同口径
    const one = { platform: "wy", title: "晴天", artist: "周杰伦", album: "叶惠美" };
    assert.equal(getDedupeKey(one), getNormKey("晴天", "周杰伦"));
    assert.equal(getDedupeKey(one, { strict: true }), getStrictKey("晴天", "周杰伦", "叶惠美"));
    // albumOf 注入（上层模型字段名不同也能用）
    assert.equal(
        getDedupeKey({ platform: "wy", title: "晴天", artist: "周杰伦", albumName: "叶惠美" } as never, {
            strict: true,
            albumOf: (item) => (item as unknown as { albumName?: string }).albumName,
        }),
        getStrictKey("晴天", "周杰伦", "叶惠美"),
    );

    console.log("  \u2713 [9] 三个键函数口径一致；albumOf 可注入");
});

test("10. 性能：5000 首去重 < 100ms（远超「离线单测 ≤1s」的要求）", () => {
    const input = [
        ...makeUniqueSongs(2500, "wy", "wy"),
        ...makeUniqueSongs(2500, "kg", "kg"),
    ];
    const startedAt = Date.now();
    const merged = dedupeByNormKey(input);
    const elapsed = Date.now() - startedAt;

    // 两个平台各 2500 首互不相同 → 全部保留
    assert.equal(merged.length, 5000);
    assert.ok(elapsed < 100, `5000 首去重耗时 ${elapsed}ms，应 < 100ms`);

    console.log(`  \u2713 [10] 5000 首去重 ${elapsed}ms`);
});
