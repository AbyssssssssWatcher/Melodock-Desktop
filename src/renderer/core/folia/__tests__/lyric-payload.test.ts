/**
 * @file Folia 歌词负载单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/lyric-payload.test.ts`
 *
 * 重点：QRC 重建必须和 Folia 的解析器对得上（行/字的毫秒都是整数，
 * 字的起始是**绝对**时间），以及 source 必须让 Folia 选对 QRC 分支。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { buildFoliaLyricMessage, buildFoliaQueueMessage, buildQrcFromLyricItems } from "../lyric-payload";
import type { IParsedLrcItem } from "@/renderer/utils/lyric-parser";

/**
 * 造一行歌词。
 *
 * @param time 行起始秒
 * @param lrc 文本
 * @param charStarts 逐字相对毫秒
 */
function line(time: number, lrc: string, charStarts?: number[]): IParsedLrcItem {
    return { time, lrc, index: 0, charStarts };
}

test("1. QRC 重建：行起始/字起始都是绝对毫秒", () => {
    const items = [
        line(2.25, "晴天", [0, 450]),
        line(4.5, "词：周杰伦", [0, 300, 600, 900, 1200]),
    ];
    const qrc = buildQrcFromLyricItems(items);
    // 末字（没有下一个字）的时长 = 行时长 - 末字起始
    assert.equal(
        qrc,
        "[2250,2250]晴(2250,450)天(2700,1800)\n" +
            "[4500,4000]词(4500,300)：(4800,300)周(5100,300)杰(5400,300)伦(5700,2800)",
    );
});

test("2. 字数与 charStarts 不一致的行跳过（宁可少一行也不整体错位）", () => {
    const items = [line(0, "三个字", [0, 100]), line(3, "对", [0])];
    const qrc = buildQrcFromLyricItems(items);
    assert.equal(qrc, "[3000,4000]对(3000,4000)");
});

test("3. 没有逐字数据返回 null（普通歌词不应伪造 karaoke）", () => {
    assert.equal(buildQrcFromLyricItems([line(0, "普通歌词")]), null);
    assert.equal(buildQrcFromLyricItems([]), null);
});

test("4. 末字时长用行时长兜底，不会为 0", () => {
    const qrc = buildQrcFromLyricItems([line(1, "一二", [0, 200])]);
    assert.equal(qrc, "[1000,4000]一(1000,200)二(1200,3800)");
});

test("5. 歌词来源映射：QQ 走 QRC 分支，网易走 netease 分支", () => {
    const base = {
        items: [line(0, "词", [0])],
        hasTranslation: true,
        title: "歌",
        artist: "人",
        duration: 200,
    };
    assert.equal(buildFoliaLyricMessage({ ...base, source: "tx" })?.source, "qq");
    assert.equal(buildFoliaLyricMessage({ ...base, source: "wy" })?.source, "netease");
    assert.equal(buildFoliaLyricMessage({ ...base, source: "qishui" })?.source, "qq");
});

test("6. 翻译与逐字标记只在实际有内容时置 true", () => {
    const withAll = buildFoliaLyricMessage({
        items: [line(0, "词", [0])],
        hasTranslation: true,
        title: "歌",
        artist: "人",
        duration: 200,
        source: "tx",
    });
    assert.ok(withAll);
    assert.equal(withAll.hasLyric, true);
    assert.equal(withAll.hasTranslatedLyric, true);
    assert.equal(withAll.hasKaraokeLyric, true);
    assert.match(withAll.lrc ?? "", /^\[00:00\.00\]词$/);

    const plain = buildFoliaLyricMessage({
        items: [line(0, "词")],
        title: "歌",
        artist: "人",
        duration: 200,
        source: "wy",
    });
    assert.ok(plain);
    assert.equal(plain.hasKaraokeLyric, false);
    assert.equal(plain.karaokeLyric, undefined);
    assert.equal(plain.translatedLyric, undefined);
});

test("7. 没有任何歌词行时返回 null", () => {
    assert.equal(
        buildFoliaLyricMessage({ items: [], title: "歌", artist: "人", duration: 200 }),
        null,
    );
});

// ---------------------------------------------------------------------------
// 播放队列（WS `queue` 事件）：宿主 → Folia 的反向事件
// ---------------------------------------------------------------------------

/**
 * 宿主队列项的原始输入（trackPlayer 的 `musicQueue`）。
 *
 * 这里只放 MD 侧的形状（`title` / `artist` / `artwork` / 秒）；Folia 收到的字段名
 * （`name` / `cover` / ...）由下面的断言钉死，并与 F 侧
 * `test/unit/services/nowPlayingProvider.test.ts` 的 `HOST_QUEUE_FIXTURE` 逐字相同。
 */
const HOST_QUEUE_INPUT = [
    { platform: "tx", id: "001", title: "晴天", artist: "周杰伦", album: "叶惠美", artwork: "https://p1.music.qq.com/a.jpg", duration: 269 },
    { platform: "wy", id: "186016", title: "七里香", artist: "周杰伦", album: "七里香", artwork: "", duration: 299 },
];

/** Folia 侧读的那份 JSON（与 `HOST_QUEUE_FIXTURE` 一字不差） */
const HOST_QUEUE_FIXTURE = [
    { id: "tx:001", name: "晴天", artist: "周杰伦", album: "叶惠美", cover: "https://p1.music.qq.com/a.jpg", duration: 269 },
    { id: "wy:186016", name: "七里香", artist: "周杰伦", album: "七里香", cover: "", duration: 299 },
];

test("8. 队列：字段名与顺序就是 Folia 侧读的那份（两端契约）", () => {
    const queue = buildFoliaQueueMessage(HOST_QUEUE_INPUT);
    assert.deepEqual(queue, HOST_QUEUE_FIXTURE);
    // 键集也钉死：多一个少一个都说明有一端改了协议
    assert.deepEqual(Object.keys(queue[0]).sort(), ["album", "artist", "cover", "duration", "id", "name"]);
});

test("9. 队列：id 带平台前缀，同一首歌跨平台不会撞车", () => {
    const queue = buildFoliaQueueMessage([
        { platform: "tx", id: "001" },
        { platform: "wy", id: "001" },
        { id: "no-platform" },
    ]);
    assert.deepEqual(queue.map((item) => item.id), ["tx:001", "wy:001", "no-platform"]);
});

test("10. 队列：缺 id 的脏数据丢掉（Folia 靠它高亮与去重）", () => {
    const queue = buildFoliaQueueMessage([
        { platform: "tx", id: "001", title: "留着" },
        { platform: "tx", id: "   ", title: "空 id" },
        { platform: "tx", title: "连 id 都没有" },
    ]);
    assert.deepEqual(queue.map((item) => item.name), ["留着"]);
    // 非数组也不抛
    assert.deepEqual(buildFoliaQueueMessage(null), []);
    assert.deepEqual(buildFoliaQueueMessage(undefined), []);
});

test("11. 队列：时长取整到秒，负数 / 非数字归零", () => {
    const queue = buildFoliaQueueMessage([
        { id: "a", duration: 269.6 },
        { id: "b", duration: -3 },
        { id: "c" },
        { id: "d", duration: Number.NaN },
    ]);
    assert.deepEqual(queue.map((item) => item.duration), [270, 0, 0, 0]);
});

test("12. 队列：没给的文本字段给空串，不是 undefined", () => {
    const [item] = buildFoliaQueueMessage([{ id: "a" }]);
    assert.equal(item.name, "");
    assert.equal(item.artist, "");
    assert.equal(item.album, "");
    assert.equal(item.cover, "");
});

test("13. 队列：空队列就是空数组（Folia 收到它会清空拼贴墙）", () => {
    assert.deepEqual(buildFoliaQueueMessage([]), []);
});
