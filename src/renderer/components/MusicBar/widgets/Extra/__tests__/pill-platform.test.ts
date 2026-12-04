/**
 * @file components/MusicBar/widgets/Extra/__tests__/pill-platform.test.ts
 * @description
 * 播放条平台口径单测（`PlatformPill` 与 `SourcePill` 共用 `resolvePillPlatform`）。
 *
 * 覆盖：
 * - 有当前歌曲的实际取址 meta → 展示实际平台（跨平台时带来源平台）；
 * - 没有 meta → 回落歌曲自身（歌单来源）平台；
 * - meta 的 `songId` 与当前歌曲不匹配 → **不采用**上一首的旧 meta（避免切歌瞬间闪错平台）；
 * - footer 同时存在「查看日志」与「查找其它版本」按钮（源码契约）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { IResolveMeta } from "@renderer/core/media-source/store";
import { resolvePillPlatform } from "../pill-platform";

function song(platform: string, id: string): IMusic.IMusicItem {
    return { platform, id, title: `${platform}-${id}`, artist: "歌手" };
}

function meta(patch: Partial<IResolveMeta> & Pick<IResolveMeta, "songPlatform" | "songId" | "actualPlatform">): IResolveMeta {
    return {
        actualId: patch.actualId ?? patch.songId,
        sourceId: "script::wy",
        nativeQuality: "flac",
        crossPlatform: patch.actualPlatform !== patch.songPlatform,
        ...patch,
    };
}

test("有实际取址 meta：展示实际平台（与 PlatformPill 同口径）", () => {
    const current = song("qishui", "100");
    const info = resolvePillPlatform(
        current,
        meta({ songPlatform: "qishui", songId: "100", actualPlatform: "wy", actualId: "200" }),
    );
    assert.equal(info.platform, "wy", "SourcePill 文案应取 actualPlatform");
    assert.equal(info.sourcePlatform, "qishui");
    assert.equal(info.crossPlatform, true);
});

test("无 meta / 未取址：回落歌曲自身（歌单来源）平台", () => {
    const current = song("qishui", "100");
    const info = resolvePillPlatform(current, null);
    assert.equal(info.platform, "qishui");
    assert.equal(info.sourcePlatform, "qishui");
    assert.equal(info.crossPlatform, false);

    // 有 meta 但没 actualPlatform 也回落
    const partial = meta({ songPlatform: "qishui", songId: "100", actualPlatform: "" });
    const info2 = resolvePillPlatform(current, partial);
    assert.equal(info2.platform, "qishui");
});

test("meta 的 songId 不匹配：不采用上一首的旧 meta", () => {
    const current = song("qishui", "100");
    // 平台相同但 id 不同 —— 上一首的跨平台结果，不能当当前这首的
    const stale = meta({ songPlatform: "qishui", songId: "999", actualPlatform: "wy", actualId: "200" });
    const info = resolvePillPlatform(current, stale);
    assert.equal(info.platform, "qishui", "songId 不匹配时必须回落到歌曲自身平台");
    assert.equal(info.crossPlatform, false);

    // 平台不同更不能采用
    const otherPlatform = meta({ songPlatform: "tx", songId: "100", actualPlatform: "wy" });
    assert.equal(resolvePillPlatform(current, otherPlatform).platform, "qishui");
});

test("源码契约：SourcePill footer 同时有「查看日志」和「查找其它版本」", () => {
    const source = readFileSync(
        join(process.cwd(), "src/renderer/components/MusicBar/widgets/Extra/index.tsx"),
        "utf-8",
    );
    assert.ok(source.includes("extra-pop--logbar-actions"), "footer 缺少按钮组容器");
    assert.ok(source.includes('t("resolve_log.view")'), "footer 缺少「查看日志」");
    assert.ok(source.includes('t("version_finder.entry")'), "footer 缺少「查找其它版本」");
    assert.ok(source.includes("<VersionFinder"), "未复用 VersionFinder 组件");
    assert.ok(
        source.includes("useVersionBaseMusic"),
        "未复用播放页同一套版本基准 hook",
    );
    // 底部「当前平台」必须走统一解析，而不是直接 currentMusic?.platform
    assert.ok(source.includes("resolvePillPlatform(currentMusic, rawMeta)"));
});