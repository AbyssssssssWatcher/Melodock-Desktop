/**
 * 验证取到的播放地址是否真的可拉流（不是「URL 非空」的假成功）。
 * 用完可删。
 */
import fs from "node:fs";
import path from "node:path";
import { LxScriptRuntime } from "../src/shared/lx-runtime/main/spike-runner";

const SOURCE_DIR = "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10";
const SCRIPT = process.argv[2] || "念心音源-V1.0.1(2).js";
const MID = process.argv[3] || "00390cuQ14GAOf";
const QUALITY = process.argv[4] || "320k";
const SOURCE = process.argv[5] || "tx";

async function main() {
    const rt = new LxScriptRuntime({
        scriptId: "verify",
        code: fs.readFileSync(path.join(SOURCE_DIR, SCRIPT), "utf8"),
        initedTimeoutMs: 15000,
        syncTimeoutMs: 8000,
    });
    await rt.init();

    const res = await rt.call({
        action: "musicUrl",
        source: SOURCE,
        quality: QUALITY,
        musicInfo: {
            songmid: MID,
            musicId: MID,
            id: MID,
            hash: MID,
            name: "枕边童话",
            singer: "小田音乐社、傲七爷(江偌绮)",
            albumName: "枕边童话",
            interval: "03:10",
        },
    });

    const url = typeof res.value === "string" ? res.value : "";
    console.log("URL:", url.slice(0, 160));
    console.log("长度:", url.length, "耗时:", res.elapsedMs, "ms");

    if (!url) {
        console.log("空值，无法验证");
        rt.dispose();
        return;
    }

    // HEAD 探测
    try {
        const head = await fetch(url, {
            method: "HEAD",
            signal: AbortSignal.timeout(10000),
        });
        console.log(
            "HEAD →",
            head.status,
            head.headers.get("content-type"),
            head.headers.get("content-length"),
        );
    } catch (e) {
        console.log("HEAD 失败:", (e as Error).message);
    }

    // Range 探测（更可靠）
    try {
        const r = await fetch(url, {
            headers: { Range: "bytes=0-1023" },
            signal: AbortSignal.timeout(10000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        console.log(
            "Range →",
            r.status,
            r.headers.get("content-type"),
            `${buf.length} bytes`,
        );
        const head3 = buf.subarray(0, 3).toString("hex");
        console.log("前 3 字节:", head3, head3 === "494433" ? "(ID3 标签，是真音频)" : "");
    } catch (e) {
        console.log("Range 失败:", (e as Error).message);
    }

    rt.dispose();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
