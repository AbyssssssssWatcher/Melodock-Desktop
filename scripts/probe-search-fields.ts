/**
 * 打印网易云 / QQ 搜索结果的完整字段，用于确定热度排序依据。
 * 用完可删。
 */
import { getAdapter } from "../src/shared/platform-adapter/main";

async function main() {
    const keyword = process.argv[2] || "晴天";

    for (const platform of ["wy", "tx"] as const) {
        const adapter = getAdapter(platform);
        if (!adapter) {
            console.log(`${platform}: 无适配器`);
            continue;
        }
        console.log(`\n========== ${platform} / ${keyword} ==========`);
        try {
            const result = await adapter.search(keyword, 1);
            console.log("命中总数:", result.total, "本页:", result.songs.length);
            result.songs.slice(0, 3).forEach((song, index) => {
                console.log(`\n--- 第 ${index + 1} 条 ---`);
                console.log(JSON.stringify(song, null, 1));
            });
        } catch (error) {
            console.log("失败:", (error as Error).message);
        }
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
