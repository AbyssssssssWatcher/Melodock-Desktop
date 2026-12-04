/**
 * @file 歌词 sidecar（落盘 / 读回）单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/track-player/__tests__/lyric-sidecar.test.ts`
 *
 * 约束：
 * ① 同目录优先、`.mdc` 走 userData 缓存（不能写到缓存文件旁边）；
 * ② 同目录不可写时要能降级到 userData，且**不抛错**；
 * ③ 已存在的文件绝不覆盖（用户手放的 lrc 不能被播放器改掉）；
 * ④ 文件头不能破坏 LRC 解析（纯文本歌词不加头）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import LyricParser from "@/renderer/utils/lyric-parser";
import {
    LyricSidecarStore,
    buildLyricDirCandidateGroups,
    buildLyricDirCandidates,
    buildLyricSidecarCachePaths,
    buildLyricSidecarCandidates,
    buildLyricSidecarHeader,
    buildLyricSidecarKey,
    buildLyricSidecarPathsNearFile,
    decorateSidecarText,
    isLyricSidecarCacheFile,
    normalizeLyricFileName,
    stripSidecarHeader,
    type ILyricSidecarFs,
} from "../lyric-sidecar";

const LRC = "[00:01.00]第一句\n[00:03.50]第二句\n[00:06.00]第三句";

const NOW = new Date("2026-11-20T12:00:00.000Z");

/**
 * 内存文件系统桩。
 *
 * `failPrefixes` 里的前缀模拟「目录不可写」（外置盘拔出 / 只读目录）：
 * 写这些路径时抛 EACCES，与真实 `fs.writeFile` 行为一致（抛错，不静默）。
 */
class MemoryFs implements ILyricSidecarFs {
    public files = new Map<string, string>();
    public mkdirCalls: string[] = [];
    public failPrefixes = new Set<string>();

    public async isFile(filePath: string): Promise<boolean> {
        return this.files.has(filePath);
    }

    public async readFile(filePath: string): Promise<string> {
        const value = this.files.get(filePath);
        if (value === undefined) {
            throw new Error(`ENOENT: ${filePath}`);
        }
        return value;
    }

    public async writeFile(filePath: string, data: string): Promise<unknown> {
        for (const prefix of this.failPrefixes) {
            if (filePath.startsWith(prefix)) {
                throw new Error(`EACCES: permission denied, open '${filePath}'`);
            }
        }
        this.files.set(filePath, data);
        return undefined;
    }

    public async mkdir(dirPath: string): Promise<unknown> {
        this.mkdirCalls.push(dirPath);
        return true;
    }
}

function createStore(fs: MemoryFs, userDataDir = "C:/UserData"): LyricSidecarStore {
    return new LyricSidecarStore(fs, async () => userDataDir);
}

test("[SL1] 缓存键：$$cacheKey 优先，origin 兜底，最后才是 platform-id", () => {
    assert.equal(buildLyricSidecarKey({ "$$cacheKey": "wy:29764473:super" }), "wy-29764473");
    assert.equal(
        buildLyricSidecarKey({ "$$originPlatform": "tx", "$$originId": "001:abc" }),
        "tx-001_abc",
    );
    assert.equal(buildLyricSidecarKey({ platform: "本地", id: "a1b2c3" }), "本地-a1b2c3");
    // 缺一半 / 键解不出 → undefined（调用方不落盘）
    assert.equal(buildLyricSidecarKey({ platform: "本地" }), undefined);
    assert.equal(buildLyricSidecarKey({ "$$cacheKey": "broken" }), undefined);
});

test("[SL2] 同目录路径与 userData 缓存路径", () => {
    assert.deepEqual(buildLyricSidecarPathsNearFile("D:\\Music\\song.mp3"), {
        main: "D:\\Music\\song.lrc",
        translation: "D:\\Music\\song-tr.lrc",
    });
    // 没有扩展名的文件也能算（去掉「最后一个扩展名」而不是整段文件名）
    assert.equal(buildLyricSidecarPathsNearFile("D:/Music/song")?.main, "D:/Music/song.lrc");
    assert.equal(buildLyricSidecarPathsNearFile(""), undefined);

    const cache = buildLyricSidecarCachePaths("C:\\UserData\\", "wy-1");
    assert.equal(cache.dir, "C:\\UserData/lyrics-cache");
    assert.equal(cache.main, "C:\\UserData/lyrics-cache/wy-1.lrc");
    assert.equal(cache.translation, "C:\\UserData/lyrics-cache/wy-1-tr.lrc");
});

test("[SL3] `.mdc` 缓存文件判定", () => {
    assert.equal(isLyricSidecarCacheFile({ "$$cacheFile": true }), true);
    assert.equal(isLyricSidecarCacheFile({ "$$localPath": "D:/c/wy_1_super.MDC" }), true);
    assert.equal(isLyricSidecarCacheFile({ "$$localPath": "D:/Music/a.mp3" }), false);
});

test("[SL4] 文件头：有时间标签才加，读回能剥掉", () => {
    const header = buildLyricSidecarHeader("wy:1", NOW);
    assert.equal(header, "// MeloDock lyric sidecar | source=wy:1 | fetched=2026-11-20T12:00:00.000Z");

    const decorated = decorateSidecarText(LRC, header);
    assert.ok(decorated.startsWith(header));
    assert.equal(stripSidecarHeader(decorated), LRC);

    // 纯文本歌词：解析器会按行兜底，头注释会被当成歌词 → 必须不加头
    const plain = "第一句\n第二句";
    assert.equal(decorateSidecarText(plain, header), plain);

    // BOM 去掉，避免头判断失效
    assert.ok(decorateSidecarText(`\uFEFF${LRC}`, header).startsWith(header));
});

test("[SL5] 普通本地文件：写同目录 `<name>.lrc`（不碰 userData）", async () => {
    const fs = new MemoryFs();
    const store = createStore(fs);

    const result = await store.write(
        { "$$localPath": "D:/Music/song.mp3", platform: "本地", id: "x" },
        { rawLrc: LRC },
        { sourceLabel: "wy:1", now: NOW },
    );

    assert.deepEqual(result.written, ["D:/Music/song.lrc"]);
    assert.deepEqual(result.failed, []);
    assert.equal(fs.mkdirCalls.length, 0);
    const written = fs.files.get("D:/Music/song.lrc") ?? "";
    assert.ok(written.startsWith("// MeloDock lyric sidecar"));
    assert.ok(written.includes("[00:01.00]第一句"));
});

test("[SL6] `.mdc` 缓存：写到 userData/lyrics-cache，不写缓存目录旁边", async () => {
    const fs = new MemoryFs();
    const store = createStore(fs);

    const result = await store.write(
        {
            "$$localPath": "C:/UserData/media-cache/wy_1_super.mdc",
            "$$cacheFile": true,
            "$$cacheKey": "wy:1:super",
            platform: "本地",
            id: "abc",
        },
        { rawLrc: LRC },
        { sourceLabel: "wy:1", now: NOW },
    );

    assert.deepEqual(result.written, ["C:/UserData/lyrics-cache/wy-1.lrc"]);
    assert.equal(fs.files.has("C:/UserData/media-cache/wy_1_super.lrc"), false);
    assert.deepEqual(fs.mkdirCalls, ["C:/UserData/lyrics-cache"]);
});

test("[SL7] 同目录不可写：静默降级到 userData，不抛错", async () => {
    const fs = new MemoryFs();
    fs.failPrefixes.add("D:/Music/");
    const store = createStore(fs);

    const result = await store.write(
        { "$$localPath": "D:/Music/song.mp3", platform: "本地", id: "x" },
        { rawLrc: LRC },
        { sourceLabel: "wy:1", now: NOW },
    );

    // 先试同目录（失败），再落缓存 —— 两个结果都要如实回传
    assert.deepEqual(result.written, ["C:/UserData/lyrics-cache/本地-x.lrc"]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].path, "D:/Music/song.lrc");
});

test("[SL8] 已存在的歌词文件绝不覆盖（用户手放的 lrc 优先保留）", async () => {
    const fs = new MemoryFs();
    fs.files.set("D:/Music/song.lrc", "用户自己写的词");
    const store = createStore(fs);

    const result = await store.write(
        { "$$localPath": "D:/Music/song.mp3", platform: "本地", id: "x" },
        { rawLrc: LRC },
        { sourceLabel: "wy:1", now: NOW },
    );

    assert.deepEqual(result.written, []);
    assert.deepEqual(result.skipped, ["D:/Music/song.lrc"]);
    assert.equal(fs.files.get("D:/Music/song.lrc"), "用户自己写的词");
});

test("[SL9] 读回：同目录优先于 userData，主歌词与翻译各自读", async () => {
    const fs = new MemoryFs();
    const header = buildLyricSidecarHeader("wy:1", NOW);
    fs.files.set("D:/Music/song.lrc", decorateSidecarText(LRC, header));
    fs.files.set("D:/Music/song-tr.lrc", "[00:01.00]翻译行");
    fs.files.set("C:/UserData/lyrics-cache/本地-x.lrc", "[00:09.00]缓存里的旧词");
    const store = createStore(fs);

    const content = await store.read({ "$$localPath": "D:/Music/song.mp3", platform: "本地", id: "x" });

    assert.equal(content?.rawLrc, LRC);
    assert.equal(content?.translation, "[00:01.00]翻译行");
    // 带文件头 → 我们落盘的 sidecar（调用方会排在内嵌标签之前）
    assert.equal(content?.isPersisted, true);
});

test("[SL10] 读回：`.mdc` 只认 userData 缓存；只有翻译时提到主轨", async () => {
    const fs = new MemoryFs();
    fs.files.set("C:/UserData/lyrics-cache/wy-1.lrc", LRC);
    const store = createStore(fs);

    const fromCache = await store.read({
        "$$localPath": "C:/UserData/media-cache/wy_1_super.mdc",
        "$$cacheFile": true,
        "$$cacheKey": "wy:1:super",
        platform: "本地",
        id: "abc",
    });
    assert.equal(fromCache?.rawLrc, LRC);
    // userData 缓存里的一定是我们落盘的（写入时带头；即便没有也按 sidecar 处理）
    assert.equal(fromCache?.isPersisted, true);

    // 只有翻译文件：与插件层一致，把翻译提到主轨，避免「有词却判成没词」
    const fs2 = new MemoryFs();
    fs2.files.set("D:/Music/song-tr.lrc", "[00:01.00]只有翻译");
    const onlyTranslation = await createStore(fs2).read({
        "$$localPath": "D:/Music/song.mp3",
        platform: "本地",
        id: "x",
    });
    assert.equal(onlyTranslation?.rawLrc, "[00:01.00]只有翻译");

    // 什么都没有
    const empty = await createStore(new MemoryFs()).read({
        "$$localPath": "D:/Music/song.mp3",
        platform: "本地",
        id: "x",
    });
    assert.equal(empty, undefined);
});

test("[SL10b] 读回候选与插件层一致：`.lrc` → `.LRC` → `.txt`", async () => {
    assert.deepEqual(buildLyricSidecarCandidates("D:/Music/song.mp3"), {
        main: ["D:/Music/song.lrc", "D:/Music/song.LRC", "D:/Music/song.txt"],
        translation: ["D:/Music/song-tr.lrc", "D:/Music/song-tr.LRC", "D:/Music/song-tr.txt"],
    });

    const fs = new MemoryFs();
    fs.files.set("D:/Music/song.txt", "[00:01.00]txt 里的词");
    const content = await createStore(fs).read({
        "$$localPath": "D:/Music/song.mp3",
        platform: "本地",
        id: "x",
    });
    assert.equal(content?.rawLrc, "[00:01.00]txt 里的词");
    // 用户自己放的 lrc / txt 没有文件头 → 不是 sidecar，排在内嵌标签之后
    assert.equal(content?.isPersisted, false);
});

test("[SL10c] 只有制作名单的歌词不落盘（正文判据用未加头的原文）", async () => {
    const fs = new MemoryFs();
    const result = await createStore(fs).write(
        { "$$localPath": "D:/Music/song.mp3", platform: "本地", id: "x" },
        { rawLrc: "[00:00.00] 作词 : 某某\n[00:00.00] 出品：某某公司" },
        { sourceLabel: "wy:1", now: NOW },
    );
    assert.deepEqual(result.written, []);
    assert.equal(fs.files.size, 0);
});

test("[SL11] 文件头不影响 LRC 解析（行数 / 时间 / 文本完全一致）", () => {
    const header = buildLyricSidecarHeader("wy:1", NOW);
    const plain = new LyricParser(LRC);
    const decorated = new LyricParser(decorateSidecarText(LRC, header));

    const plainItems = plain.getLyricItems().map((item) => [item.time, item.lrc]);
    const decoratedItems = decorated.getLyricItems().map((item) => [item.time, item.lrc]);

    // 头注释在第一个时间标签之前，会被解析器丢弃 —— 行数不能多出一行
    assert.equal(decoratedItems.length, plainItems.length);
    assert.deepEqual(decoratedItems, plainItems);
    assert.equal(decoratedItems[0][1], "第一句");
});

test("[SL12] lyrics/ 目录候选：三层（扁平 → 歌手 → 歌手/专辑）", () => {
    const candidates = buildLyricDirCandidateGroups({
        "$$localPath": "D:/Music/song.mp3",
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
    });

    assert.deepEqual(candidates.main, [
        "D:/Music/lyrics/夜曲.lrc",
        "D:/Music/lyrics/周杰伦/夜曲.lrc",
        "D:/Music/lyrics/周杰伦/十一月的萧邦/夜曲.lrc",
    ]);
    assert.deepEqual(candidates.translation, [
        "D:/Music/lyrics/夜曲-tr.lrc",
        "D:/Music/lyrics/周杰伦/夜曲-tr.lrc",
        "D:/Music/lyrics/周杰伦/十一月的萧邦/夜曲-tr.lrc",
    ]);

    // Windows 反斜杠路径：目录部分按原样保留，新增层级统一用 `/`（fs 两者都认）
    const windowsPath = buildLyricDirCandidateGroups({
        "$$localPath": "D:\\Music\\song.mp3",
        title: "夜曲",
    });
    assert.deepEqual(windowsPath.main, ["D:\\Music/lyrics/夜曲.lrc"]);

    // 没有专辑时只有两层（不会拼出 `//` 空目录）
    const noAlbum = buildLyricDirCandidateGroups({
        "$$localPath": "D:/Music/song.mp3",
        title: "夜曲",
        artist: "周杰伦",
    });
    assert.equal(noAlbum.main.length, 2);
});

test("[SL13] 文件名归一化：非法字符 / 首尾空格 / 结尾点 / 多歌手取第一位", () => {
    assert.equal(normalizeLyricFileName('  a<b>c:d"e/f\\g|h?i*  '), "a_b_c_d_e_f_g_h_i_");
    assert.equal(normalizeLyricFileName("  歌名  "), "歌名");
    // Windows 会静默截断结尾的点与空格
    assert.equal(normalizeLyricFileName("song.."), "song");
    // 中文不受影响，连续空格合并成一个
    assert.equal(normalizeLyricFileName("夜   曲"), "夜 曲");
    assert.equal(normalizeLyricFileName(undefined), "");

    const candidates = buildLyricDirCandidateGroups({
        "$$localPath": "D:/Music/song.mp3",
        title: "  bad:name  ",
        artist: "周杰伦/费玉清",
        album: "十一月的萧邦",
    });
    assert.deepEqual(candidates.main, [
        "D:/Music/lyrics/bad_name.lrc",
        "D:/Music/lyrics/周杰伦/bad_name.lrc",
        "D:/Music/lyrics/周杰伦/十一月的萧邦/bad_name.lrc",
    ]);
});

test("[SL14] lyrics/ 目录候选：无路径 / 无标题 / 缓存文件都返回空", () => {
    const empty: { main: string[]; translation: string[] } = { main: [], translation: [] };
    assert.deepEqual(buildLyricDirCandidateGroups({ title: "夜曲", artist: "周杰伦" }), empty);
    assert.deepEqual(buildLyricDirCandidateGroups({ "$$localPath": "D:/Music/song.mp3" }), empty);
    assert.deepEqual(
        buildLyricDirCandidateGroups({ "$$localPath": "D:/Music/song.mp3", title: "   " }),
        empty,
    );
    // `.mdc` 播放缓存不会在缓存目录旁边有 lyrics/
    assert.deepEqual(
        buildLyricDirCandidateGroups({
            "$$localPath": "C:/UserData/media-cache/wy_1_super.mdc",
            "$$cacheFile": true,
            title: "夜曲",
            artist: "周杰伦",
        }),
        empty,
    );
});

test("[SL15] lyrics/ 目录读取：先浅后深，翻译只在命中的同层找", async () => {
    const fs = new MemoryFs();
    fs.files.set("D:/Music/lyrics/周杰伦/十一月的萧邦/夜曲.lrc", "[00:01.00]深层主轨");
    fs.files.set("D:/Music/lyrics/周杰伦/十一月的萧邦/夜曲-tr.lrc", "[00:01.00]深层翻译");
    const item = {
        "$$localPath": "D:/Music/song.mp3",
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
    };

    const deep = await createStore(fs).readFromLyricDir(item);
    assert.equal(deep?.rawLrc, "[00:01.00]深层主轨");
    assert.equal(deep?.translation, "[00:01.00]深层翻译");

    // 扁平层一旦命中就赢，不会再去拼深层翻译
    fs.files.set("D:/Music/lyrics/夜曲.lrc", "[00:02.00]扁平主轨");
    const shallow = await createStore(fs).readFromLyricDir(item);
    assert.equal(shallow?.rawLrc, "[00:02.00]扁平主轨");
    assert.equal(shallow?.translation, undefined);

    // 目录不存在 / 没有候选 → undefined（调用方继续走内嵌 / 在线）
    const none = await createStore(new MemoryFs()).readFromLyricDir(item);
    assert.equal(none, undefined);
});

test("[SL16] lyrics/ 目录命中后只落 userData 缓存，不改用户的目录", async () => {
    const fs = new MemoryFs();
    const store = createStore(fs);

    const result = await store.write(
        {
            "$$localPath": "D:/Music/song.mp3",
            title: "夜曲",
            artist: "周杰伦",
            platform: "本地",
            id: "x",
        },
        { rawLrc: LRC },
        { sourceLabel: "lyrics-dir", now: NOW, target: "cache" },
    );

    assert.deepEqual(result.written, ["C:/UserData/lyrics-cache/本地-x.lrc"]);
    assert.equal(fs.files.has("D:/Music/song.lrc"), false);
    assert.equal(fs.files.has("D:/Music/lyrics/夜曲.lrc"), false);
    assert.deepEqual(fs.mkdirCalls, ["C:/UserData/lyrics-cache"]);
});

test("[SL17] 扁平候选：三层完整输入 → 每层「主轨 + 紧随其后的 -tr.lrc」", () => {
    assert.deepEqual(
        buildLyricDirCandidates({
            filePath: "D:/Music/song.mp3",
            title: "夜曲",
            artist: "周杰伦",
            album: "十一月的萧邦",
        }),
        [
            "D:/Music/lyrics/夜曲.lrc",
            "D:/Music/lyrics/夜曲-tr.lrc",
            "D:/Music/lyrics/周杰伦/夜曲.lrc",
            "D:/Music/lyrics/周杰伦/夜曲-tr.lrc",
            "D:/Music/lyrics/周杰伦/十一月的萧邦/夜曲.lrc",
            "D:/Music/lyrics/周杰伦/十一月的萧邦/夜曲-tr.lrc",
        ],
    );

    // Windows 反斜杠路径：目录部分按原样保留，新增层级统一用 `/`（fs 两者都认）
    assert.deepEqual(
        buildLyricDirCandidates({ filePath: "D:\\Music\\song.mp3", title: "夜曲" }),
        ["D:\\Music/lyrics/夜曲.lrc", "D:\\Music/lyrics/夜曲-tr.lrc"],
    );

    // 扁平列表与分组视图必须严格对应（main[i] / translation[i] 同层配对）
    const flat = buildLyricDirCandidates({
        filePath: "D:/Music/song.mp3",
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
    });
    const groups = buildLyricDirCandidateGroups({
        "$$localPath": "D:/Music/song.mp3",
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
    });
    assert.deepEqual(flat, groups.main.flatMap((main, index) => [main, groups.translation[index]]));
});

test("[SL18] 扁平候选：缺 album → 只有前两层", () => {
    assert.deepEqual(
        buildLyricDirCandidates({
            filePath: "D:/Music/song.mp3",
            title: "夜曲",
            artist: "周杰伦",
        }),
        [
            "D:/Music/lyrics/夜曲.lrc",
            "D:/Music/lyrics/夜曲-tr.lrc",
            "D:/Music/lyrics/周杰伦/夜曲.lrc",
            "D:/Music/lyrics/周杰伦/夜曲-tr.lrc",
        ],
    );
    // album 只是空白 → 与缺失等价，不会拼出空目录
    assert.equal(
        buildLyricDirCandidates({
            filePath: "D:/Music/song.mp3",
            title: "夜曲",
            artist: "周杰伦",
            album: "   ",
        }).length,
        4,
    );
});

test("[SL19] 扁平候选：缺 artist → 只有第一层（album 也就不再参与）", () => {
    assert.deepEqual(
        buildLyricDirCandidates({
            filePath: "D:/Music/song.mp3",
            title: "夜曲",
            album: "十一月的萧邦",
        }),
        ["D:/Music/lyrics/夜曲.lrc", "D:/Music/lyrics/夜曲-tr.lrc"],
    );
    assert.equal(
        buildLyricDirCandidates({ filePath: "D:/Music/song.mp3", title: "夜曲", artist: "" }).length,
        2,
    );
});

test("[SL20] 扁平候选：标题里的 Windows 非法字符被替换成 `_`", () => {
    const candidates = buildLyricDirCandidates({
        filePath: "D:/Music/song.mp3",
        title: "  bad:name?x*  ",
        artist: "周杰伦",
        album: "十一月的萧邦",
    });
    assert.deepEqual(candidates, [
        "D:/Music/lyrics/bad_name_x_.lrc",
        "D:/Music/lyrics/bad_name_x_-tr.lrc",
        "D:/Music/lyrics/周杰伦/bad_name_x_.lrc",
        "D:/Music/lyrics/周杰伦/bad_name_x_-tr.lrc",
        "D:/Music/lyrics/周杰伦/十一月的萧邦/bad_name_x_.lrc",
        "D:/Music/lyrics/周杰伦/十一月的萧邦/bad_name_x_-tr.lrc",
    ]);
    // 歌手 / 专辑同样归一化：斜杠是目录分隔符，不能原样进目录名
    assert.deepEqual(
        buildLyricDirCandidates({
            filePath: "D:/Music/song.mp3",
            title: "夜曲",
            artist: "周杰伦/费玉清",
            album: "A|B",
        }).slice(2),
        [
            "D:/Music/lyrics/周杰伦/夜曲.lrc",
            "D:/Music/lyrics/周杰伦/夜曲-tr.lrc",
            "D:/Music/lyrics/周杰伦/A_B/夜曲.lrc",
            "D:/Music/lyrics/周杰伦/A_B/夜曲-tr.lrc",
        ],
    );
    // 大小写保持原样（文件系统不敏感由调用方的 fs 判定）
    assert.equal(
        buildLyricDirCandidates({ filePath: "D:/Music/song.mp3", title: "Hello World" })[0],
        "D:/Music/lyrics/Hello World.lrc",
    );
});

test("[SL21] 扁平候选：空输入 / 无目录路径 → []", () => {
    assert.deepEqual(buildLyricDirCandidates({}), []);
    assert.deepEqual(buildLyricDirCandidates({ title: "夜曲", artist: "周杰伦" }), []);
    assert.deepEqual(buildLyricDirCandidates({ filePath: "D:/Music/song.mp3" }), []);
    assert.deepEqual(buildLyricDirCandidates({ filePath: "D:/Music/song.mp3", title: "   " }), []);
    // 裸文件名定位不到目录（没有分隔符）
    assert.deepEqual(buildLyricDirCandidates({ filePath: "song.mp3", title: "夜曲" }), []);
});