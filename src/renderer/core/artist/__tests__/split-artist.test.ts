/**
 * @file core/artist 单测：歌手名拆分与平台窄化
 * @description
 * 运行：`npx tsx --test src/renderer/core/artist/__tests__/split-artist.test.ts`
 *
 * 为什么专测这一层：全站「点歌手名 → 进歌手页」的**显示**和**搜索**都走
 * `splitArtistDisplayNames` 的同一份拆分规则。它一拆错，UI 上就多出一个
 * 根本不存在的歌手按钮，点进去必然搜不到（还会打三个平台的请求）。
 *
 * 这里只测纯函数，**不发任何网络请求**：`resolveArtist` 会用
 * `PlatformAdapter`（渲染进程桥），跑测试时没有 `window`，所以不在覆盖范围内。
 * 拆分规则本身与网络无关，测它就够了。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    artistMatchesExpected,
    buildArtistPath,
    classifyMatch,
    isSheetPlatform,
    normalizeSongTitle,
    pickBestArtist,
    splitArtistDisplayNames,
    toSheetPlatform,
} from "../index";
import type { IRemoteArtistBrief } from "@shared/platform-adapter/main/types";

test("splitArtistDisplayNames: ` / ` 分隔的多人被拆开，且保留原名", () => {
    assert.deepEqual(splitArtistDisplayNames("周杰伦 / 杨瑞代"), ["周杰伦", "杨瑞代"]);
});

test("splitArtistDisplayNames: 不带空格的 `/`、全角 `／` 同样生效", () => {
    assert.deepEqual(splitArtistDisplayNames("周杰伦/杨瑞代"), ["周杰伦", "杨瑞代"]);
    assert.deepEqual(splitArtistDisplayNames("周杰伦／杨瑞代"), ["周杰伦", "杨瑞代"]);
});

test("splitArtistDisplayNames: `&` 被当成分隔符（`A&B` → 两个人）", () => {
    assert.deepEqual(splitArtistDisplayNames("A&B"), ["A", "B"]);
    assert.deepEqual(splitArtistDisplayNames("A＆B"), ["A", "B"]);
});

test("splitArtistDisplayNames: `feat.` / `ft.` / `vs.` 都当分隔符", () => {
    assert.deepEqual(splitArtistDisplayNames("A feat. B"), ["A", "B"]);
    assert.deepEqual(splitArtistDisplayNames("A ft. B"), ["A", "B"]);
    assert.deepEqual(splitArtistDisplayNames("A FEAT. B"), ["A", "B"], "大小写不敏感");
    assert.deepEqual(splitArtistDisplayNames("A vs. B"), ["A", "B"]);
});

test("splitArtistDisplayNames: 顿号 / 中文逗号 / 分号 / × 都能拆", () => {
    assert.deepEqual(splitArtistDisplayNames("A、B、C"), ["A", "B", "C"]);
    assert.deepEqual(splitArtistDisplayNames("A，B；C"), ["A", "B", "C"]);
    assert.deepEqual(splitArtistDisplayNames("A × B"), ["A", "B"]);
    assert.deepEqual(splitArtistDisplayNames("A, B; C"), ["A", "B", "C"]);
});

test("splitArtistDisplayNames: 单人名原样返回，两侧空白被 trim", () => {
    assert.deepEqual(splitArtistDisplayNames("单人名"), ["单人名"]);
    assert.deepEqual(splitArtistDisplayNames("   周杰伦   "), ["周杰伦"]);
    // 括号内容**不清洗**：洗掉就搜不到（`Beyond` 和 `Beyond (黄家驹)` 是两个搜索词）
    assert.deepEqual(splitArtistDisplayNames("Beyond (黄家驹)"), ["Beyond (黄家驹)"]);
});

test("splitArtistDisplayNames: 空值 / 空白 / 纯分隔符返回空数组（不产出空名字按钮）", () => {
    assert.deepEqual(splitArtistDisplayNames(""), []);
    assert.deepEqual(splitArtistDisplayNames(null), []);
    assert.deepEqual(splitArtistDisplayNames(undefined), []);
    assert.deepEqual(splitArtistDisplayNames("   "), []);
    assert.deepEqual(splitArtistDisplayNames(" / "), []);
    assert.deepEqual(splitArtistDisplayNames("&&"), []);
});

test("splitArtistDisplayNames: 重复名字去重，且保持首次出现的顺序", () => {
    assert.deepEqual(splitArtistDisplayNames("周杰伦 / 周杰伦"), ["周杰伦"]);
    assert.deepEqual(splitArtistDisplayNames("B / A / B / A"), ["B", "A"]);
});

/**
 * ⚠️ 已知限制（**现状记录，本任务未修**）：
 *
 * `&` 在真实世界里既可能是分隔符（`A&B` 合唱），也可能是名字本身的一部分
 * （`Simon & Garfunkel`、`Earth, Wind & Fire`）。当前实现一律当分隔符拆开，
 * 这两个组合歌手会被显示成两个按钮，且都搜不到歌手页。
 *
 * 这条用例把现状钉住，等统一决策（只对已知组合做白名单，或改成按平台返回的
 * `artist` 数组渲染）改完之后，这条断言会失败并被一起更新 —— 而不是悄悄漂移。
 */
test("splitArtistDisplayNames: 已知限制 —— 组合名里的 `&` 会被误拆（现状）", () => {
    assert.deepEqual(splitArtistDisplayNames("Simon & Garfunkel"), ["Simon", "Garfunkel"]);
    assert.deepEqual(splitArtistDisplayNames("Earth, Wind & Fire"), [
        "Earth",
        "Wind",
        "Fire",
    ]);
});

test("isSheetPlatform / toSheetPlatform: 只认内置五平台，插件平台一律 undefined", () => {
    assert.equal(isSheetPlatform("wy"), true);
    assert.equal(isSheetPlatform("tx"), true);
    assert.equal(isSheetPlatform("kg"), true);
    assert.equal(isSheetPlatform("kw"), true);
    assert.equal(isSheetPlatform("qishui"), true);

    // 本地音乐 / 插件平台 / 空值都不是 SheetPlatform
    assert.equal(isSheetPlatform("local"), false);
    assert.equal(isSheetPlatform("bilibili"), false);
    assert.equal(isSheetPlatform(""), false);
    assert.equal(isSheetPlatform(null), false);
    assert.equal(isSheetPlatform(undefined), false);

    assert.equal(toSheetPlatform("wy"), "wy");
    assert.equal(toSheetPlatform("bilibili"), undefined);
    assert.equal(toSheetPlatform(undefined), undefined);
});

test("buildArtistPath: 名字与头像走 query，platform/id 做 URI 编码", () => {
    assert.equal(
        buildArtistPath({ platform: "tx", id: "0025NhlN2yWrP4", name: "周杰伦" }),
        `/main/artist/tx/0025NhlN2yWrP4?name=${encodeURIComponent("周杰伦")}`,
    );
    assert.equal(
        buildArtistPath({ platform: "wy", id: "6452", name: "陈奕迅", avatar: "http://a/b.jpg" }),
        `/main/artist/wy/6452?name=${encodeURIComponent("陈奕迅")}&avatar=${encodeURIComponent(
            "http://a/b.jpg",
        )}`,
    );
    // 没有名字/头像时不带 `?`，避免出现空 query
    assert.equal(buildArtistPath({ platform: "kw", id: "336", name: "" }), "/main/artist/kw/336");
});

/**
 * `pickBestArtist` 的用例全部来自**真实平台返回**（三家搜索接口的实际结果）。
 *
 * 这一层是「点歌手名」的最后一道关：判错就是进错人的页面，而且用户很难察觉
 * （页面有内容、有照片、只是不是他要的那个人）。所以宁可返回 `undefined`
 * 让上层降级，也不猜。
 */
function brief(name: string, extra: Partial<IRemoteArtistBrief> = {}): IRemoteArtistBrief {
    return {
        platform: "tx",
        id: `id-${name}`,
        name,
        ...extra,
    };
}

test("pickBestArtist: 唯一精确匹配直接命中", () => {
    const hit = pickBestArtist("周杰伦", [
        brief("周杰伦", { id: "0025NhlN2yWrP4", songCount: 1013 }),
        brief("Lara梁心颐", { songCount: 184 }),
        brief("张惠妹", { songCount: 676 }),
    ]);
    assert.equal(hit?.id, "0025NhlN2yWrP4");
});

test("pickBestArtist: 全角空格被归一化，同名候选取平台首条（不按歌曲数重排）", () => {
    /**
     * 实测 QQ 音乐搜 `宇多田ヒカル` 会返回 `宇多田\u3000ヒカル`（全角空格）与
     * `宇多田ヒカル`，归一化后两者完全相等。
     *
     * **这里断言的是「取首条」，不是「取歌曲数大的那条」** ——
     * 早期版本按 `songCount` 挑，被 `玛莎` 的反例推翻：
     * 平台首条是真歌手（5 首），后面的同名幽灵号报 27 首，按数量排就进了幽灵号。
     * 歌曲数是平台给的垃圾值（QQ 音乐的死号能报到 833），不能用来排序。
     * 空壳的兜底交给歌手页（`name === ""` → 「暂无资料」）。
     */
    const hit = pickBestArtist("宇多田ヒカル", [
        brief("宇多田\u3000ヒカル", { id: "001ZQX6D0lSN9j", songCount: 1 }),
        brief("宇多田ヒカル", { id: "001BLabT25tU7A", songCount: 329 }),
    ]);
    assert.equal(hit?.id, "001ZQX6D0lSN9j");
});

test("pickBestArtist: 同名多条且都没有 songCount 时取第一条，不崩", () => {
    const hit = pickBestArtist("某人", [brief("某人", { id: "a" }), brief("某人", { id: "b" })]);
    assert.equal(hit?.id, "a");
});

test("pickBestArtist: 没有精确匹配且候选很多 → 不猜（关键安全行为）", () => {
    // 实测：拿「周杰伦 / 杨瑞代」整串去搜，平台会返回一批无关歌手
    const hit = pickBestArtist("周杰伦 / 杨瑞代", [
        brief("周杰伦", { songCount: 1013 }),
        brief("杨瑞代", { songCount: 41 }),
        brief("Lara梁心颐", { songCount: 184 }),
    ]);
    assert.equal(hit, undefined);
});

test("pickBestArtist: 别名命中（外文名）", () => {
    const hit = pickBestArtist("Jay Chou", [
        brief("周杰伦", { id: "0025NhlN2yWrP4", alias: ["Jay Chou", "周董"], songCount: 1013 }),
        brief("张惠妹", { alias: ["A-Mei"], songCount: 676 }),
    ]);
    assert.equal(hit?.id, "0025NhlN2yWrP4");
});

test("pickBestArtist: 唯一候选时允许名字不完全相等（容忍平台写法差异）", () => {
    const hit = pickBestArtist("周杰倫", [brief("周杰伦", { songCount: 1013 })]);
    assert.equal(hit?.id, "id-周杰伦");
});

test("pickBestArtist: 空候选返回 undefined", () => {
    assert.equal(pickBestArtist("周杰伦", []), undefined);
});


/* ══════════════════════════════════════════════════════════
 * 歌名反查 + 匹配分级：两个真实错配的回归锁
 *
 * 案例都来自用户实测：
 * 1. 点 YOASOBI → 进了「YOASO BIRU」（QQ 音乐把名字索引错了）
 * 2. 点 TARA → 进了另一个叫 Tara 的歌手（韩国组合是 T-ara）
 * ══════════════════════════════════════════════════════════ */

test("normalizeSongTitle · 括号版本注记不影响比对", () => {
    assert.equal(
        normalizeSongTitle("Bo Peep Bo Peep (Japanese Ver.)"),
        normalizeSongTitle("Bo Peep Bo Peep"),
    );
    assert.equal(
        normalizeSongTitle("夜に駆ける - From THE FIRST TAKE"),
        normalizeSongTitle("夜に駆ける"),
    );
    assert.equal(normalizeSongTitle("稻香【Live】"), normalizeSongTitle("稻香"));
});

test("normalizeSongTitle · 全角空格 / 连字符 / 下划线都归一", () => {
    assert.equal(normalizeSongTitle("A　B"), normalizeSongTitle("AB"));
    assert.equal(normalizeSongTitle("A-B"), normalizeSongTitle("AB"));
    assert.equal(normalizeSongTitle("A_B"), normalizeSongTitle("AB"));
    assert.equal(normalizeSongTitle(""), "");
});

test("normalizeSongTitle · 纯括号内容不会被抹成空以外的东西", () => {
    // 歌名全是括号（少见但存在）→ 归一化后为空，调用方据此跳过反查
    assert.equal(normalizeSongTitle("(Instrumental)"), "");
});

test("classifyMatch · YOASO BIRU 对 YOASOBI 只是「包含」，不是精确同名", () => {
    // 这就是当初进错人的直接原因：包含匹配被当成了命中
    assert.equal(
        classifyMatch("YOASOBI", brief("YOASO BIRU", { songCount: 3004 })),
        "contains",
    );
    // 而真正的 YOASOBI 是精确同名 —— 排序时它会赢
    assert.equal(classifyMatch("YOASOBI", brief("YOASOBI", { songCount: 176 })), "exact");
});

test("classifyMatch · 大小写不敏感（TARA vs Tara）", () => {
    assert.equal(classifyMatch("TARA", brief("Tara", { songCount: 353 })), "exact");
    assert.equal(classifyMatch("tara", brief("TARA", { songCount: 677 })), "exact");
});

test("classifyMatch · 连字符不同算另一个人（T-ara ≠ Tara）", () => {
    // 归一化只去空白与大小写，不删连字符 —— 这里必须判「不相关」，
    // 否则 T-ara 会和另一个 Tara 混成一个人
    assert.equal(classifyMatch("TARA", brief("T-ara", { songCount: 1005 })), null);
    assert.equal(classifyMatch("T-ara", brief("T-ara", { songCount: 413 })), "exact");
});

test("classifyMatch · 别名命中（外文名）", () => {
    assert.equal(
        classifyMatch("Jay Chou", brief("周杰伦", { alias: ["Jay Chou", "周董"] })),
        "alias",
    );
});

test("classifyMatch · 完全不相关返回 null（不猜）", () => {
    assert.equal(classifyMatch("周杰伦", brief("林俊杰")), null);
    assert.equal(classifyMatch("", brief("周杰伦")), null);
});

/* ── 歌名撞车：反查必须同时校验歌手名 ─────────────────────── */

test("artistMatchesExpected · MattyB 的歌不能当成「明透」的歌（核心修复）", () => {
    // 实测：明透有《Little Bit》，MattyB 也有一首同名。只按歌名匹配会拿到 MattyB，
    // 把日系歌手送进另一个人的页面 —— 这就是用户看到的「明透 → MattyB」。
    assert.equal(artistMatchesExpected("MattyB/Haschak Sisters", "明透"), false);
    assert.equal(artistMatchesExpected("MattyB", "明透"), false);
    // 而明透自己那条能通过
    assert.equal(artistMatchesExpected("明透", "明透"), true);
});

test("artistMatchesExpected · 连字符/大小写差异算同一个人（T-ara vs TARA）", () => {
    assert.equal(artistMatchesExpected("T-ara", "TARA"), true);
    assert.equal(artistMatchesExpected("T-ara", "t-ara"), true);
});

test("artistMatchesExpected · 带前缀的正规名算同一个人（G.E.M.邓紫棋 vs 邓紫棋）", () => {
    assert.equal(artistMatchesExpected("G.E.M.邓紫棋", "邓紫棋"), true);
    assert.equal(artistMatchesExpected("周杰伦（Jay Chou）", "周杰伦"), true);
});

test("artistMatchesExpected · 单字不做「包含」判定（太容易撞车）", () => {
    // 「明」只有一个字，不能因为 `明天` 包含 `明` 就认成同一个人
    assert.equal(artistMatchesExpected("明天", "明"), false);
});

test("artistMatchesExpected · 空值一律不匹配", () => {
    assert.equal(artistMatchesExpected("", "明透"), false);
    assert.equal(artistMatchesExpected("明透", ""), false);
});
