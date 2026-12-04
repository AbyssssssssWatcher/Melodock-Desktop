/**
 * @file renderer/core/version-override/__tests__/version-override.test.ts
 * @description
 * 「查找其它版本」本地覆盖记录的单测（纯逻辑）。
 *
 * 覆盖：
 * - key 生成、写入 / 读取 / 双侧索引反查；
 * - 同一首原曲重复选用时只保留最新一条；
 * - 同一替代版本被另一首原曲选用时，旧记录必须被清理（否则恢复歧义）；
 * - 「恢复原版本」删除记录；
 * - 存储损坏时 fail-safe 回空；
 * - 队列替换纯函数（选用 / 恢复都靠它）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    VERSION_OVERRIDE_STORAGE_KEY,
    clearVersionOverride,
    findOverrideForItem,
    getOverrideByOriginalKey,
    getOverrideByReplacementKey,
    isSameVersion,
    musicItemKey,
    readVersionOverrides,
    replaceQueueItem,
    setVersionOverride,
} from "../index";

/** 内存版 localStorage（Node 环境没有） */
class MemoryStorage {
    private map = new Map<string, string>();

    getItem(key: string): string | null {
        return this.map.get(key) ?? null;
    }

    setItem(key: string, value: string): void {
        this.map.set(key, String(value));
    }

    removeItem(key: string): void {
        this.map.delete(key);
    }

    clear(): void {
        this.map.clear();
    }
}

const storage = new MemoryStorage();
(globalThis as unknown as { localStorage: MemoryStorage }).localStorage = storage;

/** 造一首歌 */
function track(platform: string, id: string, patch: Partial<IMusic.IMusicItem> = {}): IMusic.IMusicItem {
    return {
        platform,
        id,
        title: patch.title ?? `${platform}-${id}`,
        artist: patch.artist ?? "歌手",
        duration: patch.duration ?? 200,
        album: patch.album,
        artwork: patch.artwork,
        ...patch,
    };
}

test.beforeEach(() => {
    storage.clear();
});

test("musicItemKey：使用 platform:id，缺字段时为空串", () => {
    assert.equal(musicItemKey(track("wy", "123")), "wy:123");
    assert.equal(musicItemKey({ ...track("tx", "abc"), id: 42 as never }), "tx:42");
    assert.equal(musicItemKey(track("", "1")), "");
    assert.equal(musicItemKey({ ...track("wy", "1"), id: "" }), "");
    assert.equal(musicItemKey(null), "");
});

test("写入后可按原 key / 替代 key 双向反查", () => {
    const original = track("wy", "100", { title: "原版" });
    const replacement = track("tx", "200", { title: "现场版" });
    const record = setVersionOverride(original, replacement);

    assert.ok(record);
    assert.equal(record?.originalKey, "wy:100");
    assert.equal(record?.replacementKey, "tx:200");
    assert.equal(record?.updatedAt > 0, true);

    assert.equal(getOverrideByOriginalKey("wy:100")?.replacementKey, "tx:200");
    assert.equal(getOverrideByReplacementKey("tx:200")?.originalKey, "wy:100");
    // 用「当前正在播放的替代版本」也能反查到记录（重启后队列里就是它）
    assert.equal(findOverrideForItem(replacement)?.originalKey, "wy:100");
    assert.equal(findOverrideForItem(original)?.replacementKey, "tx:200");
});

test("同一首原曲重复选用：只保留最新一条，恢复基准仍是最初原曲", () => {
    const original = track("wy", "100");
    const first = track("tx", "200");
    const second = track("kg", "300");

    setVersionOverride(original, first);
    setVersionOverride(original, second);

    const records = readVersionOverrides();
    assert.equal(records.length, 1);
    assert.equal(records[0].replacementKey, "kg:300");
    // 旧替代 key 不再指向记录
    assert.equal(getOverrideByReplacementKey("tx:200"), null);
});

test("同一替代版本被另一首原曲选用：旧记录被清理，避免恢复歧义", () => {
    const a = track("wy", "100");
    const b = track("wy", "101");
    const shared = track("tx", "999");

    setVersionOverride(a, shared);
    setVersionOverride(b, shared);

    const records = readVersionOverrides();
    assert.equal(records.length, 1);
    assert.equal(records[0].originalKey, "wy:101");
    assert.equal(getOverrideByOriginalKey("wy:100"), null);
});

test("参数非法（缺 id / 同版本）时拒绝写入", () => {
    assert.equal(setVersionOverride(track("wy", ""), track("tx", "1")), null);
    assert.equal(setVersionOverride(track("wy", "1"), { ...track("wy", "1") }), null);
    assert.equal(readVersionOverrides().length, 0);
});

test("恢复原版本：删除记录后双向都查不到", () => {
    const original = track("wy", "100");
    const replacement = track("tx", "200");
    setVersionOverride(original, replacement);

    const removed = clearVersionOverride("wy:100");
    assert.equal(removed?.replacementKey, "tx:200");
    assert.equal(getOverrideByOriginalKey("wy:100"), null);
    assert.equal(getOverrideByReplacementKey("tx:200"), null);
    assert.equal(clearVersionOverride("wy:100"), null);
    assert.equal(readVersionOverrides().length, 0);
});

test("存储损坏 / 旧结构 / 不可读时 fail-safe 回空", () => {
    storage.setItem(VERSION_OVERRIDE_STORAGE_KEY, "{ not json");
    assert.deepEqual(readVersionOverrides(), []);

    storage.setItem(VERSION_OVERRIDE_STORAGE_KEY, JSON.stringify({ version: 0, byOriginalKey: {} }));
    assert.deepEqual(readVersionOverrides(), []);

    storage.setItem(
        VERSION_OVERRIDE_STORAGE_KEY,
        JSON.stringify({ version: 1, byOriginalKey: { bad: { originalKey: 1 } } }),
    );
    assert.deepEqual(readVersionOverrides(), []);
});

test("replaceQueueItem：替换命中的第一项且不修改入参", () => {
    const queue = [track("wy", "1"), track("wy", "2"), track("wy", "3")];
    const replacement = track("tx", "9");
    const next = replaceQueueItem(queue, "wy:2", replacement);

    assert.ok(next);
    assert.equal(next?.length, 3);
    assert.equal(next?.[1], replacement);
    assert.equal(queue[1].platform, "wy");
    assert.equal(queue[1].id, "2");

    assert.equal(replaceQueueItem(queue, "wy:404", replacement), null);
    assert.equal(replaceQueueItem([], "wy:1", replacement), null);
});

test("isSameVersion：按 platform + id 判断", () => {
    assert.equal(isSameVersion(track("wy", "1"), track("wy", "1")), true);
    assert.equal(isSameVersion(track("wy", "1"), track("tx", "1")), false);
    assert.equal(isSameVersion(track("wy", "1"), null), false);
    assert.equal(isSameVersion(track("wy", ""), track("wy", "")), false);
});