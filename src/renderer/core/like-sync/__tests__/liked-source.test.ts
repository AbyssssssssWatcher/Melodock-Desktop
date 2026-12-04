/**
 * @file __tests__/liked-source.test.ts
 * @description
 * 「我喜欢」**「平台」列**取值规则（`resolveLikedSourcePlatform`）的单测：纯函数、零 IO。
 *
 * 守的四件事（与任务验收项逐条对应）：
 * 1. **五家平台各自的图标取值**：`wy` / `tx` / `kg` / `qishui` / `bodian` 各自回自己；
 * 2. **没有同步去向** → {@link LIKE_SOURCE_MD}（规则 c：未登录 / 开关关闭 / 不支持 / 失败）；
 * 3. **优先级**：条目标记（`$likeSource`）> 同步记录 > 自身平台 > MD；
 * 4. **「平台」列只在「我喜欢」挂载**（`shouldShowLikedSourceColumn`）。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/liked-source.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    LIKE_SOURCE_MD,
    LIKED_SOURCE_MARKER_KEY,
    LIKED_SOURCE_PLATFORMS,
    likedSourceSongKey,
    normalizeLikedSourcePlatform,
    resolveLikedSourcePlatform,
    shouldShowLikedSourceColumn,
    withLikedSourcePlatform,
} from "../liked-source";
import { LIKE_SYNC_PLATFORMS } from "../index";

/**
 * 造一条「我喜欢」条目。
 *
 * @param platform 条目自身平台
 * @param extra 额外字段（`$likeSource` 等）
 * @returns 条目
 */
function item(platform: string, extra: Record<string, unknown> = {}): IMusic.IMusicItem {
    return { platform, id: `${platform}-id`, title: "晴天", artist: "周杰伦", ...extra } as IMusic.IMusicItem;
}

/* ------------------------------------------------------------------ */
/* 1. 五家平台 + 无去向 → MD                                            */
/* ------------------------------------------------------------------ */

test("[resolve] 五家平台各自的条目 → 各自的平台（规则 a）", () => {
    for (const platform of LIKE_SYNC_PLATFORMS) {
        assert.equal(
            resolveLikedSourcePlatform(item(platform)),
            platform,
            `${platform} 的条目必须显示 ${platform}`,
        );
    }
});

test("[resolve] 条目自身的平台不认识（本地 / 插件 / 空）→ md（规则 c）", () => {
    assert.equal(resolveLikedSourcePlatform(item("local")), LIKE_SOURCE_MD);
    assert.equal(resolveLikedSourcePlatform(item("my-plugin|1")), LIKE_SOURCE_MD);
    assert.equal(resolveLikedSourcePlatform(item("")), LIKE_SOURCE_MD);
    assert.equal(resolveLikedSourcePlatform({ id: "no-platform" } as IMusic.IMusicItem), LIKE_SOURCE_MD);
    assert.equal(resolveLikedSourcePlatform(null), LIKE_SOURCE_MD, "空条目也必须给一个合法值，不能崩");
    assert.equal(resolveLikedSourcePlatform(item("local"), { knownPlatforms: ["wy"] }), LIKE_SOURCE_MD);
});

/* ------------------------------------------------------------------ */
/* 2. 优先级                                                            */
/* ------------------------------------------------------------------ */

test("[resolve] 条目标记优先于同步记录与自身平台", () => {
    const marked = item("qishui", { [LIKED_SOURCE_MARKER_KEY]: "tx" });
    assert.equal(
        resolveLikedSourcePlatform(marked, {
            readRecord: () => "kg",
        }),
        "tx",
        "标记 = 合并时记下的来源平台，优先级最高",
    );
});

test("[resolve] 同步记录优先于自身平台（跨平台兜底落地到别家）", () => {
    const song = item("qishui");
    const records = new Map<string, string>([[likedSourceSongKey(song), "tx"]]);
    assert.equal(
        resolveLikedSourcePlatform(song, { readRecord: (key) => records.get(key) ?? null }),
        "tx",
        "汽水歌兜底写到 QQ → 显示 QQ",
    );
});

test("[resolve] 同步记录是 md（同步失败 / 没发请求）→ **不覆盖自身平台**（避免把拉取来的歌误判成 MD）", () => {
    const song = item("wy");
    assert.equal(
        resolveLikedSourcePlatform(song, {
            readRecord: (key) => (key === likedSourceSongKey(song) ? LIKE_SOURCE_MD : null),
        }),
        "wy",
        "记录 md 只表示上次没同步成功，不代表没有来源平台 —— 应显示自身平台网易云",
    );
});

test("[resolve] 记录是 md 且自身平台也不认识 → 才归 md（真正无平台来源）", () => {
    const song = item("local");
    assert.equal(
        resolveLikedSourcePlatform(song, {
            readRecord: (key) => (key === likedSourceSongKey(song) ? LIKE_SOURCE_MD : null),
        }),
        LIKE_SOURCE_MD,
        "既没有具体平台记录、自身平台也不认识，才显示 MeloDock",
    );
});

test("[resolve] 标记是脏值 / 不认识的平台 → 忽略，继续往下走", () => {
    assert.equal(
        resolveLikedSourcePlatform(item("wy", { [LIKED_SOURCE_MARKER_KEY]: "spotify" })),
        "wy",
        "不认识的平台 key 不能当图标渲染，退回自身平台",
    );
    assert.equal(
        resolveLikedSourcePlatform(item("local", { [LIKED_SOURCE_MARKER_KEY]: "md" })),
        LIKE_SOURCE_MD,
        "显式标成 md 是允许的",
    );
});

test("[resolve] 记录读取抛异常 → 当作没有记录（绝不让列表崩）", () => {
    assert.equal(
        resolveLikedSourcePlatform(item("kg"), {
            readRecord: () => {
                throw new Error("localStorage boom");
            },
        }),
        "kg",
    );
});

/* ------------------------------------------------------------------ */
/* 3. 标记写入 / 归一                                                    */
/* ------------------------------------------------------------------ */

test("[mark] withLikedSourcePlatform 返回带标记的浅拷贝，不改入参", () => {
    const song = item("wy");
    const marked = withLikedSourcePlatform(song);

    assert.equal(song[LIKED_SOURCE_MARKER_KEY], undefined, "入参不能被就地改");
    assert.notEqual(marked, song, "必须是新对象（合并进来的条目不该被就地改字段）");
    assert.equal(marked[LIKED_SOURCE_MARKER_KEY], "wy");
    assert.equal(marked.id, song.id);
    assert.equal(marked.title, song.title);
});

test("[mark] 平台不认识时不打标记（原样返回）", () => {
    const song = item("local");
    assert.equal(withLikedSourcePlatform(song), song, "本地 / 插件条目没有平台语义，别乱标");
});

test("[mark] 归一大小写与空白", () => {
    assert.equal(normalizeLikedSourcePlatform("  WY "), "wy");
    assert.equal(normalizeLikedSourcePlatform("QQ"), "", "`qq` 不是本仓库的平台 key（是 `tx`）");
    assert.equal(normalizeLikedSourcePlatform("md"), LIKE_SOURCE_MD);
    assert.equal(normalizeLikedSourcePlatform(42 as unknown), "");
});

/* ------------------------------------------------------------------ */
/* 4. 列挂载范围 + 常量一致性                                            */
/* ------------------------------------------------------------------ */

test("[column] 只有「我喜欢」挂「平台」列", () => {
    assert.equal(shouldShowLikedSourceColumn("favorite"), true);
    assert.equal(shouldShowLikedSourceColumn("favorite", "favorite"), true);
    assert.equal(shouldShowLikedSourceColumn("some-nanoid-sheet-id"), false);
    assert.equal(shouldShowLikedSourceColumn("8768409528"), false, "平台歌单 id 不能命中");
    assert.equal(shouldShowLikedSourceColumn(undefined), false);
    assert.equal(shouldShowLikedSourceColumn(null), false);
    assert.equal(shouldShowLikedSourceColumn(""), false);
    assert.equal(
        shouldShowLikedSourceColumn("favorite", "other-favorite-id"),
        false,
        "★ 只有「我喜欢」挂：其它歌单页的列模型必须保持原样",
    );
});

test("[column] 认识的平台 = 能写「我喜欢」的白名单（两处不许漂移）", () => {
    assert.deepEqual([...LIKED_SOURCE_PLATFORMS], [...LIKE_SYNC_PLATFORMS]);
    assert.ok(Object.isFrozen(LIKED_SOURCE_PLATFORMS));
});

test("[column] 查同步记录的键与列表选中键同口径（`platform:id`）", () => {
    assert.equal(likedSourceSongKey({ platform: "WY", id: " 42 " }), "wy:42");
    assert.equal(likedSourceSongKey({}), ":");
});