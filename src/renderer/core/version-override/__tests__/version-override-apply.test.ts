/**
 * @file renderer/core/version-override/__tests__/version-override-apply.test.ts
 * @description
 * R5 收口：override 必须在**任何起播入口**自动生效。
 *
 * 这里验证的是 `track-player` 统一层依赖的纯函数契约：
 * - 从歌单双击原版 → `applyVersionOverride` 返回替代版本（id / title / artist / album / artwork / duration / platform 全部替换）；
 * - 恢复原版本后回原版；
 * - 队列解析会替换队列项，但**不改歌单库**；
 * - 防链（A→B 后再从 B 选 C，记录仍以 A 为原版，不会 A→B、B→C 两条共存）；
 * - 幂等（已替代版本再解析不变）；
 * - 不触发任何平台写接口（源码级契约 + 行为级无依赖）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
    VERSION_OVERRIDE_STORAGE_KEY,
    applyVersionOverride,
    applyVersionOverrides,
    clearVersionOverride,
    readVersionOverrides,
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

function readRepoFile(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

function track(platform: string, id: string, patch: Partial<IMusic.IMusicItem> = {}): IMusic.IMusicItem {
    return {
        platform,
        id,
        title: patch.title ?? `${platform}-${id}`,
        artist: patch.artist ?? "歌手A",
        duration: patch.duration ?? 200,
        album: patch.album ?? "专辑A",
        artwork: patch.artwork ?? `https://img.example.com/${platform}/${id}.jpg`,
        ...patch,
    };
}

test.beforeEach(() => {
    storage.clear();
});

test("重启后从歌单双击原版：解析结果是替代版本的四元信息与平台 id", () => {
    const original = track("wy", "100", { title: "原版歌名", artist: "原唱", album: "原专辑" });
    const replacement = track("tx", "200", {
        title: "现场版",
        artist: "原唱/嘉宾",
        album: "现场专辑",
        duration: 245,
        artwork: "https://img.example.com/tx/live.jpg",
    });
    setVersionOverride(original, replacement);

    // 模拟重启：歌单库里仍然是原版；`trackPlayer.playMusic` 第一行会调用它
    const target = applyVersionOverride(original);

    assert.equal(target.platform, "tx");
    assert.equal(target.id, "200");
    assert.equal(target.title, "现场版");
    assert.equal(target.artist, "原唱/嘉宾");
    assert.equal(target.album, "现场专辑");
    assert.equal(target.duration, 245);
    assert.equal(target.artwork, "https://img.example.com/tx/live.jpg");

    // 取址 / 歌词 / 数据源都靠这两个字段定位
    assert.equal(`${target.platform}:${target.id}`, "tx:200");
});

test("幂等：已经是替代版本时再次解析不变（多入口重复调用安全）", () => {
    const original = track("wy", "100");
    const replacement = track("tx", "200", { title: "现场版" });
    setVersionOverride(original, replacement);

    const once = applyVersionOverride(original);
    const twice = applyVersionOverride(once);
    assert.equal(twice, once, "替代版本不能被再次替换");
});

test("恢复原版本后：解析结果回到原歌曲", () => {
    const original = track("wy", "100");
    const replacement = track("tx", "200");
    setVersionOverride(original, replacement);
    assert.equal(applyVersionOverride(original).id, "200");

    const removed = clearVersionOverride("wy:100");
    assert.ok(removed);
    assert.equal(applyVersionOverride(original), original, "恢复后应原样返回原歌曲");
    assert.deepEqual(readVersionOverrides(), []);
});

test("队列解析会替换队列项，但歌单库（入参）一个字节都不动", () => {
    const original = track("wy", "100");
    const other = track("wy", "101", { title: "另一首" });
    const replacement = track("kg", "300", { title: "酷狗版" });
    setVersionOverride(original, replacement);

    // 歌单库数据（不可变基准）
    const sheetMusic = [original, other];
    const sheetSnapshot = sheetMusic.map((item) => ({ ...item }));

    // 播放队列（`setMusicQueue` 内部会对副本做解析）
    const queue = [...sheetMusic];
    const resolvedQueue = applyVersionOverrides(queue);

    assert.equal(resolvedQueue[0].platform, "kg");
    assert.equal(resolvedQueue[0].id, "300");
    assert.equal(resolvedQueue[0].title, "酷狗版");
    assert.equal(resolvedQueue[1], other, "未命中的歌曲保持原引用");

    // 歌单库不变
    assert.equal(sheetMusic.length, 2);
    assert.equal(sheetMusic[0], original);
    assert.deepEqual(sheetMusic, sheetSnapshot);
});

test("applyVersionOverrides：无记录时返回原数组引用（避免无谓写盘）", () => {
    const queue = [track("wy", "1"), track("wy", "2")];
    assert.equal(applyVersionOverrides(queue), queue);
    assert.equal(applyVersionOverrides([]).length, 0);
});

test("防链：A→B 后再从 B 选 C，记录仍以 A 为原版，播放 A 得到 C", () => {
    const a = track("wy", "1", { title: "A" });
    const b = track("tx", "2", { title: "B" });
    const c = track("kg", "3", { title: "C" });

    setVersionOverride(a, b);
    // 调用方拿到的是已替换的队列项 B —— 必须回退到最初原版 A
    setVersionOverride(b, c);

    const records = readVersionOverrides();
    assert.equal(records.length, 1, "一条链只能有一条记录");
    assert.equal(records[0].originalKey, "wy:1");
    assert.equal(records[0].replacementKey, "kg:3");

    assert.equal(applyVersionOverride(a).id, "3");
    // B 不再有记录，不会被链式替换
    assert.equal(applyVersionOverride(b), b);
});

test("源码契约：track-player 的所有起播入口都经过统一解析点", () => {
    const source = readRepoFile("src/renderer/core/track-player/index.ts");

    // 统一解析点必须存在
    assert.ok(source.includes("applyVersionOverride"), "track-player 未引入 applyVersionOverride");
    assert.ok(source.includes("applyVersionOverrides"), "track-player 未引入 applyVersionOverrides");

    // playMusic：入口第一层
    assert.ok(
        source.includes("musicItem = applyVersionOverride(musicItem);"),
        "playMusic 未应用 override",
    );
    // setMusicQueue：队列展示 / 持久化
    assert.ok(
        source.includes("const resolvedQueue = applyVersionOverrides(musicQueue);"),
        "setMusicQueue 未应用 override",
    );
    // setCurrentMusic：所有入口最终落点
    assert.ok(
        source.includes("const resolved = musicItem ? applyVersionOverride(musicItem) : null;"),
        "setCurrentMusic 未应用 override",
    );
    // playMusicWithReplaceQueue：整队列 + 起播项
    assert.ok(
        source.includes("musicList = applyVersionOverrides(musicList);"),
        "playMusicWithReplaceQueue 未应用 override",
    );
    // 重启恢复：当前歌曲与持久化队列
    assert.ok(
        source.includes("const currentMusic = applyVersionOverride(rawCurrentMusic);"),
        "setup 恢复当前歌曲时未应用 override",
    );
    assert.ok(
        source.includes("const playList = applyVersionOverrides("),
        "setup 恢复队列时未应用 override",
    );
});

test("源码契约：override 链路不调用任何平台写接口", () => {
    const overrideSource = readRepoFile("src/renderer/core/version-override/index.ts");
    const finderSource = readRepoFile("src/renderer/components/VersionFinder/index.tsx");

    const forbidden = [
        "setSongLiked",
        "addMusicToFavorite",
        "removeMusicFromFavorite",
        "setMusicLiked",
        "platform-adapter",
        "ipcRenderer",
        "invoke(",
    ];
    for (const name of forbidden) {
        assert.equal(
            overrideSource.includes(name),
            false,
            `version-override 不应出现 ${name}（只能本地生效）`,
        );
    }

    // 小窗只允许搜索 / 取址 / 本地队列，不允许任何平台写操作
    const writeApi = ["setSongLiked", "addMusicToFavorite", "removeMusicFromFavorite", "setMusicLiked"];
    for (const name of writeApi) {
        assert.equal(
            finderSource.includes(name),
            false,
            `VersionFinder 不应调用平台写接口 ${name}`,
        );
    }
});

test("存储 key 保持稳定（重启后仍能读回）", () => {
    assert.equal(VERSION_OVERRIDE_STORAGE_KEY, "melodock.version-override.v1");
    const a = track("wy", "1");
    const b = track("tx", "2");
    setVersionOverride(a, b);
    assert.ok(storage.getItem(VERSION_OVERRIDE_STORAGE_KEY));
});