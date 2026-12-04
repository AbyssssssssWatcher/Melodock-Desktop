/**
 * @file renderer/core/folia/__tests__/provider-local.test.ts
 * @description
 * 本地曲库与 Folia / 播放器的**纯函数**单测（本地同步第 1 / 2 步）。
 *
 * 第 1 步测「id 怎么拼、字段怎么映射、封面怎么过滤、怎么排序分页」；
 * 第 2 步测「`local::<MD5>` 怎么还原成**能播**的条目」（取址规则 + 不落入 raw id 分支）。
 * 真正取 store 的那层（`provider-source.ts` 的 `case "local"`）依赖
 * `localMusicListStore` 与文件监听器，只能在真机验收。
 *
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/provider-local.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { buildMediaCacheUrl } from "@shared/media-cache/renderer";

import {
    LOCAL_CACHE_FOLDER_NAME,
    LOCAL_FOLDER_NAME_FALLBACK,
    LOCAL_PAGE_LIMIT,
    findLocalPlayItem,
    localSongHostIdOf,
    localSongRefId,
    localPlayUrlOf,
    localStorageFolderName,
    pageLocalSongs,
    pickLocalCoverUrl,
    sortLocalSongs,
    splitLocalArtists,
    toLocalSongRaw,
    type ILocalMusicEntry,
} from "../provider-local";
import { splitRawId, toPlayItem } from "../play-queue";

/** 造一条本地曲库条目 */
function makeSong(id: string, patch: Partial<ILocalMusicEntry> = {}): ILocalMusicEntry {
    return {
        id,
        title: `歌-${id}`,
        artist: "歌手A / 歌手B",
        album: "专辑X",
        duration: 114.47,
        artwork: "https://p2.music.126.net/cover.jpg",
        "$$localPath": `F:\\Music\\${id}.mp3`,
        "$$cacheFile": false,
        ...patch,
    };
}

test("toLocalSongRaw：id / 多歌手 / 时长毫秒 / 路径 / 缓存标记 / 文件夹名", () => {
    const raw = toLocalSongRaw(makeSong("d41d8cd98f00b204e9800998ecf8427e"));

    assert.equal(raw.id, "local::d41d8cd98f00b204e9800998ecf8427e");
    assert.equal(localSongRefId("abc"), "local::abc");
    assert.equal(raw.name, "歌-d41d8cd98f00b204e9800998ecf8427e");
    assert.deepEqual(raw.artists, ["歌手A", "歌手B"]);
    assert.equal(raw.album, "专辑X");
    // 114.47s → 毫秒整数（Folia 侧再除 1000 取整）
    assert.equal(raw.durationMs, 114470);
    assert.equal(raw.filePath, "F:\\Music\\d41d8cd98f00b204e9800998ecf8427e.mp3");
    assert.equal(raw.isCache, false);
    // 文件夹名取路径的父目录（F:\Music\a.mp3 → Music），Folia 本地页按它分组。
    assert.equal(raw.folderName, "Music");

    // 缓存文件与缺字段的兜底
    const cached = toLocalSongRaw(
        makeSong("x", {
            artist: "",
            album: undefined,
            duration: 0,
            artwork: undefined,
            "$$cacheFile": true,
            "$$localPath": undefined,
        }),
    );
    assert.equal(cached.isCache, true);
    assert.deepEqual(cached.artists, []);
    assert.equal(cached.album, undefined);
    assert.equal(cached.durationMs, undefined, "0 秒不该发 durationMs");
    assert.equal(cached.coverUrl, undefined);
    assert.equal(cached.filePath, undefined);
    assert.equal(cached.name, "歌-x");
    // 缓存文件一律「缓存」，与路径 / 是否有路径无关。
    assert.equal(cached.folderName, LOCAL_CACHE_FOLDER_NAME);
});

test("localStorageFolderName：缓存固定「缓存」，其余取父目录名，取不到回落「本地」", () => {
    assert.equal(localStorageFolderName(makeSong("a", { "$$localPath": "F:\\Music\\a.mp3" })), "Music");
    assert.equal(localStorageFolderName(makeSong("b", { "$$localPath": "F:/Music/cache/b.mdc" })), "cache");
    assert.equal(localStorageFolderName(makeSong("c", { "$$localPath": "F:\\Music\\a.mp3", "$$cacheFile": true })), LOCAL_CACHE_FOLDER_NAME);
    // 没有父目录（只有文件名）或没有路径时兜底
    assert.equal(localStorageFolderName(makeSong("d", { "$$localPath": "a.mp3" })), LOCAL_FOLDER_NAME_FALLBACK);
    assert.equal(localStorageFolderName(makeSong("e", { "$$localPath": undefined })), LOCAL_FOLDER_NAME_FALLBACK);
    // 末尾多余的分隔符不影响
    assert.equal(localStorageFolderName(makeSong("f", { "$$localPath": "F:\\Music\\sub\\a.mp3\\" })), "sub");
});

test("splitLocalArtists：只按 \" / \" 拆，去空白与空项", () => {
    assert.deepEqual(splitLocalArtists("A / B / C"), ["A", "B", "C"]);
    assert.deepEqual(splitLocalArtists("  A /  / B  "), ["A", "B"]);
    assert.deepEqual(splitLocalArtists("A/B"), ["A/B"], "单斜杠不是分隔符");
    assert.deepEqual(splitLocalArtists(undefined), []);
});

test("封面：只发 http(s)，data:base64 与 file:// 一律丢弃", () => {
    assert.equal(pickLocalCoverUrl("https://p2.music.126.net/a.jpg"), "https://p2.music.126.net/a.jpg");
    assert.equal(pickLocalCoverUrl("HTTP://cdn.example.com/a.png"), "HTTP://cdn.example.com/a.png");
    assert.equal(pickLocalCoverUrl(" http://a.com/b.jpg "), "http://a.com/b.jpg");

    assert.equal(pickLocalCoverUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg=="), undefined);
    assert.equal(pickLocalCoverUrl("file:///F:/Music/cover.jpg"), undefined);
    assert.equal(pickLocalCoverUrl("melodock-cache://abc"), undefined);
    assert.equal(pickLocalCoverUrl(""), undefined);
    assert.equal(pickLocalCoverUrl(undefined), undefined);

    // data:base64 不该出现在 raw 里（一首几 MB，几百首会撑爆 IPC）
    const raw = toLocalSongRaw(makeSong("y", { artwork: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" }));
    assert.equal("coverUrl" in raw, false);
});

test("pageLocalSongs：按 (title, id) 稳定排序，200 一页，越界不重复", () => {
    const songs: ILocalMusicEntry[] = [
        makeSong("b", { title: "同名歌" }),
        makeSong("a", { title: "同名歌" }),
        makeSong("c", { title: "另一个标题" }),
        makeSong("d", { title: "最后" }),
    ];

    // 同名时按 id 升序，标题不同的按标题升序
    const sorted = sortLocalSongs(songs).map((song) => song.id);
    assert.deepEqual(sorted, ["c", "a", "b", "d"]);
    // 不改入参
    assert.deepEqual(songs.map((song) => song.id), ["b", "a", "c", "d"]);

    // 第一页
    const first = pageLocalSongs(songs, 0, 2);
    assert.deepEqual(first.items.map((item) => item.id), ["local::c", "local::a"]);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 2);

    // 第二页：接得上、不重复
    const second = pageLocalSongs(songs, first.nextOffset, 2);
    assert.deepEqual(second.items.map((item) => item.id), ["local::b", "local::d"]);
    assert.equal(second.hasMore, false);
    assert.equal(second.nextOffset, 4);

    // 越界：空页 + nextOffset 原样回传（否则 Folia 会一直请求同一页）
    const beyond = pageLocalSongs(songs, 99, 2);
    assert.deepEqual(beyond.items, []);
    assert.equal(beyond.hasMore, false);
    assert.equal(beyond.nextOffset, 99);

    // limit 被夹到 200：205 首只给 200
    const many = Array.from({ length: 205 }, (_, index) =>
        makeSong(String(index).padStart(4, "0"), { title: `t${index}` }),
    );
    const big = pageLocalSongs(many, 0, 5000);
    assert.equal(big.items.length, LOCAL_PAGE_LIMIT);
    assert.equal(big.items.length, 200);
    assert.equal(big.nextOffset, 200);
    assert.equal(big.hasMore, true);

    // 缺 id 的条目会被丢掉（否则都会拼成裸 local:: 互相串）
    const withJunk = pageLocalSongs([makeSong(""), makeSong("ok")], 0, 10);
    assert.deepEqual(withJunk.items.map((item) => item.id), ["local::ok"]);
});

// ---------------------------------------------------------------------------
// 第 2 步：`local::<MD5>` 的播放解析
// ---------------------------------------------------------------------------

test("findLocalPlayItem：命中——缓存文件走 melodock-cache://，普通文件走 file://", () => {
    const md5 = "d41d8cd98f00b204e9800998ecf8427e";
    const cacheKey = "wy:1901371647:high";
    const cachePath = "F:\\Cache\\wy_1901371647_high.mdc";

    // 历史数据：`$$cacheFile` 有、`$$cacheKey` 有，但 url 还没被补全流水线改写
    const cached = makeSong(md5, {
        "$$cacheFile": true,
        "$$cacheKey": cacheKey,
        url: cachePath,
        "$$localPath": cachePath,
    });
    const cacheItem = findLocalPlayItem([cached], `local::${md5}`, {
        // 缓存文件绝不能退回 file://（前 16 字节是 `.mdc` 私有魔数，只有缓存协议能读）
        fileUrl: () => {
            throw new Error("缓存文件不该用 file://");
        },
    });

    assert.ok(cacheItem, "命中时必须有条目");
    assert.equal(cacheItem.platform, "本地", "平台必须是本地插件名，播放器才会走本地取址");
    assert.equal(cacheItem.id, md5);
    assert.equal(cacheItem.title, `歌-${md5}`);
    assert.equal(cacheItem.artist, "歌手A / 歌手B");
    assert.equal(cacheItem.album, "专辑X");
    assert.equal(cacheItem.duration, 114.47);
    assert.equal(cacheItem.url, buildMediaCacheUrl(cacheKey));
    assert.equal(cacheItem["$$cacheFile"], true);
    assert.equal(cacheItem["$$localPath"], cachePath);

    // 普通音频：以 `$$localPath` 为准拼 file://（url 缺失也不影响）
    const normal = makeSong("abc", { url: undefined, "$$localPath": "F:\\Music\\abc.mp3" });
    const normalItem = findLocalPlayItem([normal], "local::abc", {
        fileUrl: (filePath) => `file:///${filePath.replace(/\\/g, "/")}`,
    });
    assert.equal(normalItem?.url, "file:///F:/Music/abc.mp3");
    assert.equal(normalItem?.["$$cacheFile"], false);
    assert.equal(normalItem?.platform, "本地");

    // 已补全的 `.mdc`（`local-music` 把 url 写成了缓存协议）原样沿用
    const enriched = makeSong("c0ffee", {
        "$$cacheFile": true,
        url: buildMediaCacheUrl("tx:001:standard"),
        "$$cacheKey": "tx:001:standard",
    });
    assert.equal(
        findLocalPlayItem([enriched], "local::c0ffee", { fileUrl: () => "file:///nope" })?.url,
        buildMediaCacheUrl("tx:001:standard"),
    );
});

test("findLocalPlayItem：未命中返回 null，且 local:: 不会被当成平台 raw id", () => {
    const deps = { fileUrl: (filePath: string) => `file:///${filePath}` };

    // 曲库里没有这号 / 根本不是本地 id / 裸前缀
    assert.equal(findLocalPlayItem([makeSong("abc")], "local::nope", deps), null);
    assert.equal(findLocalPlayItem([], "local::abc", deps), null);
    assert.equal(findLocalPlayItem([makeSong("abc")], "tx::abc", deps), null);
    assert.equal(findLocalPlayItem([makeSong("abc")], "sheet:1/song/tx::abc", deps), null);
    assert.equal(localSongHostIdOf("local::"), null);
    assert.equal(localSongHostIdOf("sd12"), null);

    // 孤儿 `.mdc`：没有 `$$cacheKey`、url 也不是缓存协议 → 取不到地址，宁可不播
    const orphan = makeSong("orphan", { "$$cacheFile": true, url: "F:\\Cache\\orphan.mdc" });
    assert.equal(localPlayUrlOf(orphan, deps), null);
    assert.equal(findLocalPlayItem([orphan], "local::orphan", deps), null);

    /**
     * 关键回归：`local::` 不能被拆成「平台 = local」的 raw id。
     * 放过去会让 `toPlayItem` 造出没有 url 的半截条目（音源脚本 / 本地插件当场抛错），
     * 队列解析也会向主进程要一个不存在的平台。
     */
    assert.equal(splitRawId("local::d41d8cd98f00b204e9800998ecf8427e"), null);
    assert.equal(toPlayItem({ id: "local::d41d8cd98f00b204e9800998ecf8427e", name: "x" }), null);
});