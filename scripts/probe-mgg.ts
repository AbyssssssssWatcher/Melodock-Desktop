/**
 * 抓取一个 QQ 音乐 mgg 文件的前若干字节，分析加密格式。
 * 用完可删。
 */
import fs from "node:fs";
import path from "node:path";
import { LxScriptRuntime } from "../src/shared/lx-runtime/main/spike-runner";

const SOURCE_DIR = "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10";
const MID = process.argv[2] || "00390cuQ14GAOf";

async function main() {
    const rt = new LxScriptRuntime({
        scriptId: "mgg",
        code: fs.readFileSync(path.join(SOURCE_DIR, "墨澜音乐源v2.3.4.js"), "utf8"),
        initedTimeoutMs: 15000,
        syncTimeoutMs: 8000,
    });
    await rt.init();

    const res = await rt.call({
        action: "musicUrl",
        source: "tx",
        quality: "320k",
        musicInfo: { songmid: MID, musicId: MID, id: MID, hash: MID, name: "x", singer: "x", albumName: "x", interval: "03:10" },
    });
    const url = String(res.value);
    console.log("URL:", url.slice(0, 100));

    // 下载前 1024 字节
    const r = await fetch(url, {
        headers: { Range: "bytes=0-1023" },
        signal: AbortSignal.timeout(15000),
    });
    const buf = Buffer.from(await r.arrayBuffer());
    console.log("状态:", r.status, "长度:", buf.length);
    console.log("\n=== 前 64 字节 HEX ===");
    for (let i = 0; i < 64; i += 16) {
        const line = buf.subarray(i, i + 16);
        const hex = Array.from(line).map((b) => b.toString(16).padStart(2, "0")).join(" ");
        const ascii = Array.from(line).map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
        console.log(`${i.toString(16).padStart(4, "0")}  ${hex}  ${ascii}`);
    }

    console.log("\n=== 前 64 字节 ASCII 原文 ===");
    console.log(buf.subarray(0, 64).toString("latin1"));

    // 常见容器头检查
    const head4 = buf.subarray(0, 4).toString("hex");
    const headStr = buf.subarray(0, 16).toString("latin1");
    console.log("\n=== 格式判定 ===");
    console.log("前4字节 hex:", head4);
    if (head4 === "664c6143") console.log("→ FLAC");
    else if (buf.subarray(0, 4).toString() === "OggS") console.log("→ OGG（未加密）");
    else if (headStr.startsWith("fLaC")) console.log("→ FLAC");
    else console.log("→ 非明文容器，很可能是 QQ 加密格式（mgg/mflac）");

    // 保存样本供后续分析
    const out = path.join(SOURCE_DIR, "..", "mgg-sample.bin");
    fs.writeFileSync(out, buf);
    console.log("\n样本已保存:", out);
    fs.writeFileSync(path.join(SOURCE_DIR, "..", "mgg-url.txt"), url);
    console.log("URL 已保存（用于拉完整文件）");

    rt.dispose();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
