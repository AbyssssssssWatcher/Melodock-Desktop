/**
 * 验证搜索结果的封面补齐效果。用完可删。
 */
import { wyAdapter } from "../src/shared/platform-adapter/main/adapters/wy";

async function main() {
    const result = await wyAdapter.search("晴天", 1);
    const before = result.songs.filter((s) => s.artwork).length;
    console.log(`搜索前封面：${before} / ${result.songs.length}`);

    const hydrated = await wyAdapter.hydrateSearchCovers?.(result.songs.slice(0, 10));
    const list = hydrated ?? result.songs.slice(0, 10);
    const after = list.filter((s) => s.artwork).length;
    console.log(`补水后封面：${after} / ${list.length}`);

    list.slice(0, 3).forEach((song) => {
        console.log(`  ${song.title} — ${song.artist}　${song.artwork ? "有封面" : "无封面"}`);
    });
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
