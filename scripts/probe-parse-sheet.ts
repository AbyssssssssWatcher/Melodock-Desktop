/**
 * 用真实导出文件验证歌单解析器。
 */
import fs from "node:fs";
import { parseWujieSheetJson } from "../src/renderer/utils/parse-sheet-file";

const file = "C:/Users/mayiw/Downloads/无界收藏(1).json";
const text = fs.readFileSync(file, "utf8");

const result = parseWujieSheetJson(text);

console.log("歌单名:", result.name);
console.log("歌曲数:", result.songs.length);
console.log("");
console.log("=== 前 5 首 ===");
result.songs.slice(0, 5).forEach((song, index) => {
    console.log(
        `${index + 1}. [${song.platform}] ${song.title} — ${song.artist}　${song.duration}s　专辑《${song.album ?? "-"}》　封面:${song.artwork ? "有" : "无"}`,
    );
});

const withCover = result.songs.filter((song) => song.artwork).length;
const withPlatform = result.songs.filter((song) => song.platform && song.platform !== "unknown").length;
console.log("");
console.log(`封面覆盖: ${withCover}/${result.songs.length}`);
console.log(`平台识别: ${withPlatform}/${result.songs.length}`);
