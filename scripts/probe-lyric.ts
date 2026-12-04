import { getLyric } from "../src/shared/platform-adapter/main/lyric";

async function main() {
    // 周杰伦 - 晴天（wy）
    const wy = await getLyric("wy", "186016");
    console.log("wy 晴天：lrc 长度 =", wy.rawLrc?.length ?? 0);
    console.log("  前两行:", (wy.rawLrc ?? "").split("\n").slice(0, 2).join(" | "));

    // 任素汐 - 当世界年纪小（tx）
    const tx = await getLyric("tx", "000MCGCE2vTNt8");
    console.log("tx 当世界年纪小：lrc 长度 =", tx.rawLrc?.length ?? 0);
    console.log("  前两行:", (tx.rawLrc ?? "").split("\n").slice(0, 2).join(" | "));
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
