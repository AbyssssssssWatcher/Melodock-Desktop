/**
 * @file 播放缓存「通用容器格式」纯函数单测
 * @description
 * 运行：`npx tsx --test src/shared/media-cache/__tests__/format.test.ts`
 *
 * 这里只 import `../format`（零 electron / 零 fs / 零 Buffer 依赖）。
 * 覆盖本次「缓存从 `.mdc` 私有容器改成通用格式」的三块核心契约：
 * 1. 按文件头识别容器 → 决定落盘扩展名与 MIME；
 * 2. 文件名规则（扩展名、旁车、旧魔数、剥扩展名）；
 * 3. 内嵌标签与旁车元数据的合并顺序（封面只认旁车）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    CACHE_CONTAINER_EXTENSIONS,
    LEGACY_CACHE_EXT,
    LEGACY_CACHE_MAGIC_SIZE,
    LEGACY_CACHE_MAGIC_TEXT,
    cacheFileNameFor,
    containerFromUrl,
    detectAudioContainer,
    fallbackContainer,
    isCacheContainerFileName,
    isLegacyCacheMagic,
    mergeAudioTagMeta,
    resolveEntryLegacyFlag,
    sidecarFileNameFor,
    stripCacheFileExtension,
} from "../format";

/** 把 ASCII 片段写成 Uint8Array（模拟文件头） */
function headOf(text: string, total = 16): Uint8Array {
    const buffer = new Uint8Array(total);
    for (let index = 0; index < text.length && index < total; index += 1) {
        buffer[index] = text.charCodeAt(index);
    }
    return buffer;
}

/** 造一个非 ASCII 字节头 */
function bytesOf(values: number[], total = 16): Uint8Array {
    const buffer = new Uint8Array(total);
    values.forEach((value, index) => {
        buffer[index] = value;
    });
    return buffer;
}

test("[format] 按文件头识别常见容器", () => {
    assert.deepEqual(detectAudioContainer(headOf("fLaC")), { ext: "flac", mime: "audio/flac" });
    assert.deepEqual(detectAudioContainer(headOf("OggS")), { ext: "ogg", mime: "audio/ogg" });
    assert.deepEqual(detectAudioContainer(headOf("....ftyp")), { ext: "m4a", mime: "audio/mp4" });
    assert.deepEqual(detectAudioContainer(headOf("RIFF....WAVE")), {
        ext: "wav",
        mime: "audio/wav",
    });
    assert.deepEqual(detectAudioContainer(headOf("FORM....AIFF")), {
        ext: "aiff",
        mime: "audio/aiff",
    });
    assert.deepEqual(detectAudioContainer(headOf("ID3")), { ext: "mp3", mime: "audio/mpeg" });
    // MPEG 帧同步（0xFF 0xFB）
    assert.deepEqual(detectAudioContainer(bytesOf([0xff, 0xfb, 0x90, 0x64])), {
        ext: "mp3",
        mime: "audio/mpeg",
    });
    assert.deepEqual(detectAudioContainer(headOf("MAC ")), { ext: "ape", mime: "audio/ape" });
});

test("[format] 认不出的文件头返回 null（不瞎猜）", () => {
    assert.equal(detectAudioContainer(headOf("hello world!")), null);
    assert.equal(detectAudioContainer(new Uint8Array([])), null);
});

test("[format] URL 扩展名兜底与最坏情况回退 mp3", () => {
    assert.deepEqual(containerFromUrl("https://x.com/a/b.flac?token=1"), {
        ext: "flac",
        mime: "audio/flac",
    });
    assert.deepEqual(containerFromUrl("https://x.com/a.m4a#t=10"), { ext: "m4a", mime: "audio/mp4" });
    assert.equal(containerFromUrl("https://x.com/stream"), null);
    assert.equal(containerFromUrl("https://x.com/a.unknown"), null);
    assert.deepEqual(fallbackContainer("https://x.com/stream"), { ext: "mp3", mime: "audio/mpeg" });
});

test("[format] 缓存文件名按「键转义 + 真实扩展名」生成", () => {
    assert.equal(cacheFileNameFor("wy:123:standard", "flac"), "wy_123_standard.flac");
    assert.equal(
        cacheFileNameFor("tx:000hHhHq29dCNY:master", ".mp3"),
        "tx_000hHhHq29dCNY_master.mp3",
    );
    // 非法字符（冒号、斜杠）继续沿用旧转义规则，保证索引与文件名历史一致
    assert.equal(cacheFileNameFor("tx:a/b:c", "ogg"), "tx_a_b_c.ogg");
});

test("[format] 旁车文件名 = 音频文件名 + .meta.json", () => {
    assert.equal(sidecarFileNameFor("wy_123_standard.flac"), "wy_123_standard.flac.meta.json");
});

test("[format] 剥扩展名：通用容器与旧 .mdc 都能剥掉，未知扩展保留", () => {
    assert.equal(stripCacheFileExtension("wy_1_high.mp3"), "wy_1_high");
    assert.equal(stripCacheFileExtension("wy_1_high.FLAC"), "wy_1_high");
    assert.equal(stripCacheFileExtension("wy_1_high.mdc"), "wy_1_high");
    assert.equal(stripCacheFileExtension("F:/cache/wy_1_high.ogg"), "wy_1_high");
    assert.equal(stripCacheFileExtension("wy_1_high"), "wy_1_high");
    assert.equal(stripCacheFileExtension("wy_1_high.txt"), "wy_1_high.txt");
});

test("[format] 通用容器扩展名白名单判定", () => {
    for (const ext of CACHE_CONTAINER_EXTENSIONS) {
        assert.equal(isCacheContainerFileName(`a.${ext}`), true, `${ext} 应被识别`);
    }
    assert.equal(isCacheContainerFileName("a.mdc"), false, "旧私有容器不在通用白名单里");
    assert.equal(isCacheContainerFileName("a.txt"), false);
    assert.equal(isCacheContainerFileName("noext"), false);
});

test("[format] 旧版魔数识别：16 字节完整匹配才算", () => {
    assert.equal(LEGACY_CACHE_MAGIC_SIZE, 16);
    assert.equal(isLegacyCacheMagic(headOf(LEGACY_CACHE_MAGIC_TEXT)), true);
    assert.equal(isLegacyCacheMagic(headOf(LEGACY_CACHE_MAGIC_TEXT).subarray(0, 15)), false, "长度不足");
    assert.equal(isLegacyCacheMagic(headOf("ID3")), false);
    assert.equal(LEGACY_CACHE_EXT, ".mdc");
});

test("[format] 索引条目 legacy 标记：旧 .mdc 补 true、新容器为 false、显式值优先", () => {
    // 升级后旧索引没有 legacy 字段，只能靠扩展名补齐（否则协议会按 0 偏移读，把魔数当音频）
    assert.equal(resolveEntryLegacyFlag("wy_1_high.mdc"), true);
    assert.equal(resolveEntryLegacyFlag("wy_1_high.MDC"), true);
    assert.equal(resolveEntryLegacyFlag("wy_1_high.mp3"), false);
    assert.equal(resolveEntryLegacyFlag("wy_1_high.flac"), false);
    // 显式 false 的新条目不能被「看起来像旧名」覆盖
    assert.equal(resolveEntryLegacyFlag("wy_1_high.mdc", false), false);
    assert.equal(resolveEntryLegacyFlag("wy_1_high.mp3", true), true);
});

test("[format] 元数据合并：内嵌优先、旁车补缺、封面只认旁车", () => {
    const embedded = { title: "内嵌标题", duration: 200 };
    const sidecar = {
        title: "旁车标题",
        artist: "旁车歌手",
        album: "旁车专辑",
        artwork: "https://img/cover.jpg",
        duration: 180,
    };
    const merged = mergeAudioTagMeta(embedded, sidecar);
    assert.equal(merged?.title, "内嵌标题", "内嵌标签优先");
    assert.equal(merged?.artist, "旁车歌手", "内嵌缺失由旁车补");
    assert.equal(merged?.album, "旁车专辑");
    assert.equal(merged?.duration, 200, "时长以内嵌为准");
    assert.equal(merged?.artwork, "https://img/cover.jpg", "封面只认旁车");
});

test("[format] 元数据合并：只有封面也算有效；全空返回 null", () => {
    assert.deepEqual(mergeAudioTagMeta(null, { artwork: "https://img/a.jpg" }), {
        title: undefined,
        artist: undefined,
        album: undefined,
        duration: undefined,
        artwork: "https://img/a.jpg",
    });
    assert.equal(mergeAudioTagMeta(null, null), null);
    assert.equal(mergeAudioTagMeta({}, { title: "  " }), null, "纯空白不算有效字段");
});