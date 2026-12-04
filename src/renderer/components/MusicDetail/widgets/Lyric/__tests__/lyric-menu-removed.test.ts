/**
 * @file MusicDetail/widgets/Lyric/__tests__/lyric-menu-removed.test.ts
 * @description 守卫：上游 MusicFree 遗留的「歌词右键菜单」已被彻底移除。
 *
 * 该菜单（字号调节 / 下载歌词 / 关联歌词）与右下角歌词外观功能冲突，已整段删除。
 * 这里做源码级反向断言，防止后续有人从旧分支 / 上游再把它带回来（会重新出现两套字号入口）。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicDetail/widgets/Lyric/__tests__/lyric-menu-removed.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 相对仓库根（`run-tests.mjs` 以 `mf-desktop` 为 cwd 启动）读源码 */
function readRepoFile(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

const TSX = "src/renderer/components/MusicDetail/widgets/Lyric/index.tsx";
const SCSS = "src/renderer/components/MusicDetail/widgets/Lyric/index.scss";

test("歌词组件不再引用歌词右键菜单", () => {
    const source = readRepoFile(TSX);
    assert.equal(source.includes("LyricContextMenu"), false, "仍有 LyricContextMenu 组件");
    assert.equal(
        source.includes("showCustomContextMenu"),
        false,
        "仍引用 showCustomContextMenu",
    );
    assert.equal(source.includes("onContextMenu"), false, "仍有右键监听 onContextMenu");
    assert.equal(source.includes("lyric_ctx_"), false, "仍有 lyric_ctx_ 文案引用");
});

test("歌词样式不再包含右键菜单样式", () => {
    const scss = readRepoFile(SCSS);
    assert.equal(scss.includes("lyric-ctx-menu"), false, "仍有 .lyric-ctx-menu 样式");
    assert.equal(scss.includes("font-size-button"), false, "仍有 .font-size-button 样式");
});

test("歌词组件仍保留右下角歌词外观入口（未误删）", () => {
    const source = readRepoFile(TSX);
    // 右下角的「歌词外观」按钮与桌面歌词开关仍在
    assert.equal(source.includes("LyricStylePopover"), true);
    assert.equal(source.includes("lyric-options-container"), true);
});
