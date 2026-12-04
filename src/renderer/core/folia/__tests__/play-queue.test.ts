/**
 * @file renderer/core/folia/__tests__/play-queue.test.ts
 * @description
 * 资料库点播回传的 id → 播放队列还原的契约测试。
 *
 * 锁的是三条曾经真机踩过/差点踩的坑：
 * 1. `tx::<songmid>` 要被拆成 `platform=tx` / `id=<songmid>`（拆错整条链路取不到地址）；
 * 2. 解析失败必须是 `null` 占位，**不能**吞掉下标 —— 否则「点第 3 首播第 2 首」；
 * 3. 修不出来的歌绝不构造空标题条目（音源脚本会崩在 `reading 'code'`）。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveFoliaPlayQueue, splitRawId, toPlayItem } from "../play-queue";

/** 造一首本地歌（渲染层 provider 池里那种带额外字段的条目） */
const localSong = (platform: string, id: string): IMusic.IMusicItem => ({
    platform,
    id,
    title: `${platform}-${id}`,
    artist: "本地歌手",
    duration: 200,
});

describe("Folia 点播 id 解析", () => {
    describe("splitRawId", () => {
        it("tx::<songmid> 拆成平台与 songmid", () => {
            assert.deepEqual(splitRawId("tx::000rvzuy0pcw4a"), {
                platform: "tx",
                mediaId: "000rvzuy0pcw4a",
            });
        });

        it("sheet 外壳与空串都不算 raw id", () => {
            assert.equal(splitRawId("sheet:1/song/tx::abc"), null);
            assert.equal(splitRawId("s12"), null);
            assert.equal(splitRawId("::abc"), null);
        });
    });

    describe("toPlayItem", () => {
        it("补齐播放需要的六个字段", () => {
            const item = toPlayItem({
                id: "tx::000rvzuy0pcw4a",
                name: "老街",
                artists: ["李荣浩"],
                album: "模特",
                coverUrl: "https://y.gtimg.cn/x.jpg",
                durationMs: 269_000,
            });
            assert.deepEqual(item, {
                platform: "tx",
                id: "000rvzuy0pcw4a",
                title: "老街",
                artist: "李荣浩",
                album: "模特",
                artwork: "https://y.gtimg.cn/x.jpg",
                duration: 269,
            });
        });

        it("缺歌手/缺 id 时分别兜底与拒绝", () => {
            const noArtist = toPlayItem({ id: "tx::a" });
            assert.equal(noArtist?.artist, "未知歌手");
            assert.equal(noArtist?.title, "未知歌曲");
            assert.equal(noArtist?.duration, undefined);
            assert.equal(toPlayItem({ id: "abc" }), null);
        });
    });

    describe("resolveFoliaPlayQueue", () => {
        it("本地歌单 id 走渲染层池，raw tx id 一次批量问主进程", async () => {
            const asked: string[][] = [];
            const queue = await resolveFoliaPlayQueue(
                ["sheet:1/song/wy::31877488", "tx::mid-a", "sheet:1/song/tx::mid-local"],
                {
                    getLegacySong: () => undefined,
                    findLocalSong: async (id) => {
                        if (id === "sheet:1/song/wy::31877488") {
                            return localSong("wy", "31877488");
                        }
                        if (id === "sheet:1/song/tx::mid-local") {
                            return localSong("tx", "mid-local");
                        }
                        return null;
                    },
                    resolveSongs: async (ids) => {
                        asked.push([...ids]);
                        return [{ id: "tx::mid-a", name: "老街", artists: ["李荣浩"] }];
                    },
                },
            );

            assert.equal(asked.length, 1, "整页只允许一次批量补详情");
            assert.deepEqual(asked[0], ["tx::mid-a"], "本地 id 不该去问主进程");
            assert.equal(queue.length, 3);
            assert.equal(queue[0]?.platform, "wy");
            assert.equal(queue[1]?.platform, "tx");
            assert.equal(queue[1]?.id, "mid-a");
            assert.equal(queue[2]?.id, "mid-local");
        });

        it("按原下标对齐：中间一首解析不出来时为 null，后面不下标前移", async () => {
            const queue = await resolveFoliaPlayQueue(["tx::a", "tx::missing", "tx::c"], {
                getLegacySong: () => undefined,
                findLocalSong: async () => null,
                resolveSongs: async () => [
                    { id: "tx::a", name: "A" },
                    { id: "tx::c", name: "C" },
                ],
            });
            assert.equal(queue[0]?.title, "A");
            assert.equal(queue[1], null);
            assert.equal(queue[2]?.title, "C");
        });

        it("旧版 s<n> 快照 id 仍能还原（跨版本队列）", async () => {
            const legacy = localSong("wy", "999");
            const queue = await resolveFoliaPlayQueue(["s3"], {
                getLegacySong: async (id) => (id === "s3" ? legacy : undefined),
                findLocalSong: async () => null,
                resolveSongs: async () => {
                    throw new Error("不该问主进程");
                },
            });
            assert.deepEqual(queue[0], legacy);
        });

        it("补详情抛错时整批降级为 null，不向上冒泡", async () => {
            const queue = await resolveFoliaPlayQueue(["tx::a"], {
                getLegacySong: () => undefined,
                findLocalSong: async () => null,
                resolveSongs: async () => {
                    throw new Error("子进程挂了");
                },
            });
            assert.deepEqual(queue, [null]);
        });

        it("同一首歌在队列里重复出现时共用一份条目", async () => {
            const queue = await resolveFoliaPlayQueue(["tx::a", "tx::a"], {
                getLegacySong: () => undefined,
                findLocalSong: async () => null,
                resolveSongs: async () => [{ id: "tx::a", name: "A" }],
            });
            assert.equal(queue[0], queue[1], "两个槽位应指向同一个对象");
        });
    });
});