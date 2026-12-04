/**
 * @file renderer/core/track-player/__tests__/dedupe-across-platforms.test.ts
 * @description
 * 跨平台同歌去重（R6）的纯函数单测。
 *
 * 运行：`npx tsx --test src/renderer/core/track-player/__tests__/dedupe-across-platforms.test.ts`
 *
 * 钉住四件事：
 * 1. 四个平台的同一首歌 → 合并成 1 条；
 * 2. flag 关闭 → 恢复 4 条；
 * 3. 版本词（Live / 伴奏）硬隔离、歌手集合不同不合并、时长差过大不合并；
 * 4. 「内部保留多平台源」与「代表项优先自身平台」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { dedupeAcrossPlatforms } from "../dedupe-across-platforms";

/** 造一首歌 */
function song(platform: string, extra: Partial<IMusic.IMusicItem> = {}): IMusic.IMusicItem {
    return {
        platform,
        id: `${platform}-id`,
        title: "本末",
        artist: "某歌手",
        duration: 200,
        ...extra,
    };
}

test("① 四个平台同一首歌 → 合并为 1 条，分组保留 4 个来源", () => {
    const list = [
        song("wy", { id: "wy-1" }),
        song("tx", { id: "tx-1" }),
        song("kg", { id: "kg-1" }),
        song("kw", { id: "kw-1" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    assert.equal(result.items.length, 1, "队列只剩 1 条");
    assert.equal(result.groups.length, 1, "只有 1 个分组");
    assert.equal(result.groups[0].sources.length, 4, "内部分组保留全部 4 个平台来源");
    assert.equal(result.removed, 3, "合并掉 3 条");
});

test("② 关闭 flag（enabled=false）→ 恢复 4 条", () => {
    const list = [
        song("wy", { id: "wy-1" }),
        song("tx", { id: "tx-1" }),
        song("kg", { id: "kg-1" }),
        song("kw", { id: "kw-1" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: false });
    assert.equal(result.items.length, 4, "关闭去重后 4 条原样保留");
    assert.equal(result.removed, 0);
});

test("③ Live 版与原版硬隔离（版本词不同不合并）", () => {
    const list = [
        song("wy", { id: "a", title: "本末" }),
        song("tx", { id: "b", title: "本末 (Live)" }),
        song("kg", { id: "c", title: "本末（伴奏）" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    assert.equal(result.items.length, 3, "原版 / Live / 伴奏 各自独立，不误合并");
});

test("③b 版本词必须是完整词（Delivery 里的 live 不算版本标记）", () => {
    const list = [
        song("wy", { id: "a", title: "Delivery" }),
        song("tx", { id: "b", title: "Delivery (Live)" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    assert.equal(result.items.length, 2, "Delivery 与 Delivery (Live) 是不同版本，不能因 substring 误合并");
});

test("④ 同歌名不同歌手 → 不合并（合唱 vs 独唱）", () => {
    const list = [
        song("wy", { id: "a", title: "默", artist: "李荣浩 / 周杰伦" }),
        song("tx", { id: "b", title: "默", artist: "李荣浩" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    assert.equal(result.items.length, 2, "歌手集合不同不合并");
});

test("④b 同歌名同一批歌手、署名顺序不同 → 合并", () => {
    const list = [
        song("wy", { id: "a", title: "刀马旦", artist: "李玟 / 周杰伦" }),
        song("tx", { id: "b", title: "刀马旦", artist: "周杰伦 / 李玟" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    assert.equal(result.items.length, 1, "署名顺序不同应合并");
});

test("⑤ 时长弱证据：相差过大不合并，接近则合并", () => {
    const close = dedupeAcrossPlatforms(
        [
            song("wy", { id: "a", duration: 200 }),
            song("tx", { id: "b", duration: 203 }),
        ],
        { enabled: true },
    );
    assert.equal(close.items.length, 1, "时长差 3s（≤5s）应合并");

    const far = dedupeAcrossPlatforms(
        [
            song("wy", { id: "a", duration: 200 }),
            song("tx", { id: "b", duration: 300 }),
        ],
        { enabled: true },
    );
    assert.equal(far.items.length, 2, "时长差 100s 判为不同版本");
});

test("⑤b 任一条缺时长 → 不拦截（弱证据只做减法）", () => {
    const result = dedupeAcrossPlatforms(
        [
            song("wy", { id: "a", duration: 200 }),
            { platform: "tx", id: "b", title: "本末", artist: "某歌手" },
        ],
        { enabled: true },
    );
    assert.equal(result.items.length, 1);
});

test("⑥ 代表项优先 preferPlatform（自身平台）", () => {
    const list = [
        song("wy", { id: "wy-1" }),
        song("tx", { id: "tx-1" }),
        song("kg", { id: "kg-1" }),
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true, preferPlatform: "tx" });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].platform, "tx", "代表项应是自身平台 tx");
});

test("⑦ representativeOf：任意原始条目都能映射到其组代表项", () => {
    const list = [
        song("wy", { id: "wy-1" }),
        song("tx", { id: "tx-1" }),
        song("kg", { id: "kg-1", duration: 999 }), // 时长差太大 → 单独一组
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    // wy / tx 同组；kg 单组
    assert.equal(result.items.length, 2);
    const repOfTx = result.representativeOf(list[1]);
    assert.equal(repOfTx.platform, "wy", "tx 被合并进 wy 组，代表项应为 wy");
    // 用「platform+id 等价对象」也能映射
    const repOfCopy = result.representativeOf({ platform: "tx", id: "tx-1", title: "本末", artist: "某歌手" });
    assert.equal(repOfCopy.platform, "wy");
    // kg 独立组，代表项是它自己
    assert.equal(result.representativeOf(list[2]).platform, "kg");
});

test("⑧ 缺身份的条目不会被误合并，也不会被吞掉", () => {
    const list: IMusic.IMusicItem[] = [
        { platform: "", id: "", title: "本末", artist: "某歌手" } as IMusic.IMusicItem,
        { platform: "wy", id: "wy-1", title: "本末", artist: "某歌手", duration: 200 },
    ];
    const result = dedupeAcrossPlatforms(list, { enabled: true });
    assert.equal(result.items.length, 2, "缺身份的条目单独成组，不被合并");
});
