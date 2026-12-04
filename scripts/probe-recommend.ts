/**
 * 验证免登录推荐接口（网易云新歌 + 推荐歌单）。
 * 用完可删。
 */
import { getAdapter } from "../src/shared/platform-adapter/main";

async function main() {
    const wy = getAdapter("wy");
    if (!wy) {
        console.error("无 wy 适配器");
        process.exit(1);
    }

    console.log("=== 推荐新歌 ===");
    try {
        const songs = await wy.getRecommendNewSongs?.(10);
        console.log("条数:", songs?.length ?? 0);
        (songs ?? []).slice(0, 5).forEach((song, index) => {
            console.log(
                `  ${index + 1}. ${song.title} — ${song.artist}　${song.duration}s　封面:${song.artwork ? "有" : "无"}`,
            );
        });
    } catch (error) {
        console.log("失败:", (error as Error).message);
    }

    console.log("\n=== 推荐歌单 ===");
    try {
        const sheets = await wy.getRecommendPlaylists?.(6);
        console.log("条数:", sheets?.length ?? 0);
        (sheets ?? []).forEach((sheet, index) => {
            console.log(
                `  ${index + 1}. ${sheet.title}　id=${sheet.id}　封面:${sheet.artwork ? "有" : "无"}`,
            );
        });
    } catch (error) {
        console.log("失败:", (error as Error).message);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
