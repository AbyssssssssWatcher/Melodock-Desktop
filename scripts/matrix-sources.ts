/**
 * 多音源 × 多歌曲 取址命中率矩阵。
 *
 * 回答一个问题：**多个音源叠起来，QQ 音乐的播放成功率能不能救回来。**
 * 单音源（星海）实测只有 ~25%，本脚本用用户真实收藏里的 10 首 tx 歌曲，
 * 逐个音源尝试取址，统计单源命中率与多源联合命中率。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/matrix-sources.ts
 * npx tsx scripts/matrix-sources.ts --quality=320k
 * npx tsx scripts/matrix-sources.ts --limit=5
 * ```
 */
import fs from "node:fs";
import path from "node:path";
import { LxScriptRuntime } from "../src/shared/lx-runtime/main/spike-runner";

const SOURCE_DIR =
    "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10";

/** 5 个已验证可初始化的音源 */
const SCRIPTS = [
    "HelloWorld音源(中秋快乐).js",
    "星海音乐源 v2.3.11(1).js",
    "墨澜音乐源v2.3.4.js",
    "lx-玉宁熙 (2)(1).js",
    "念心音源-V1.0.1(2).js",
];

/** 用户真实收藏里的 QQ 音乐歌曲 */
const TX_SONGS = [
    { songmid: "00390cuQ14GAOf", name: "枕边童话", singer: "小田音乐社、傲七爷(江偌绮)", albumName: "枕边童话", interval: "03:10" },
    { songmid: "00223SeS0WdgMw", name: "息継ぎ", singer: "ロクデナシ", albumName: "日陰", interval: "02:59" },
    { songmid: "000rvzuy0pcw4a", name: "Cordeiro De Nanã", singer: "Os Tincoas", albumName: "Os Tincoãs", interval: "02:57" },
    { songmid: "003Kuqzk1mix9K", name: "千年の祈り", singer: "姬神", albumName: "千年回廊", interval: "05:15" },
    { songmid: "000MCGCE2vTNt8", name: "当世界年纪小", singer: "任素汐", albumName: "当世界年纪小", interval: "04:56" },
    { songmid: "0038W0WD0TlByu", name: "远航星的告别", singer: "鸣潮先约电台、jixwang、Tarokiki、Emi Evans", albumName: "星轨消逝之夜", interval: "03:45" },
    { songmid: "000hHhHq29dCNY", name: "尕连手 (雷鬼版)", singer: "段兴华", albumName: "尕连手（雷鬼版）", interval: "03:52" },
    { songmid: "001noXQM0BAlHZ", name: "我是你的小狗", singer: "西彬", albumName: "《我是你的小狗》漫画同名主题曲", interval: "03:15" },
    { songmid: "004Nn9kj2qndCo", name: "DAMIDAMI", singer: "Sihan、三Z-STUDIO、HOYO-MiX", albumName: "绝区零-DAMIDAMI", interval: "03:11" },
    { songmid: "001Lw64L2mqMZW", name: "爱河 (如果晚霞绕过火车)", singer: "唐昌正", albumName: "爱河 (如果晚霞绕过火车)", interval: "03:17" },
];

const QUALITY_CANDIDATES = ["320k", "128k"];

function parseArgs() {
    const args = process.argv.slice(2);
    const get = (f: string) => {
        const i = args.indexOf(f);
        return i >= 0 ? args[i + 1] : undefined;
    };
    return {
        quality: get("--quality"),
        limit: Number(get("--limit") || 0),
    };
}

/** 喂给脚本的字段超集（星海只认 hash??songmid??id，不同作者读的字段不同） */
function buildMusicInfo(song: (typeof TX_SONGS)[number]) {
    return {
        songmid: song.songmid,
        musicId: song.songmid,
        id: song.songmid,
        hash: song.songmid,
        name: song.name,
        singer: song.singer,
        albumName: song.albumName,
        album: song.albumName,
        interval: song.interval,
    };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ICell {
    ok: boolean;
    reason?: string;
    ms: number;
}

async function main() {
    const { quality, limit } = parseArgs();
    const qualities = quality ? [quality] : QUALITY_CANDIDATES;
    const songs = limit > 0 ? TX_SONGS.slice(0, limit) : TX_SONGS;

    console.log(`音源数：${SCRIPTS.length}　歌曲数：${songs.length}　音质档：${qualities.join(" → ")}`);

    const runtimes: Array<{ name: string; rt: LxScriptRuntime }> = [];
    for (const file of SCRIPTS) {
        const full = path.join(SOURCE_DIR, file);
        if (!fs.existsSync(full)) {
            console.log(`跳过（不存在）：${file}`);
            continue;
        }
        const rt = new LxScriptRuntime({
            scriptId: file.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 20),
            code: fs.readFileSync(full, "utf8"),
            initedTimeoutMs: 15000,
            syncTimeoutMs: 8000,
        });
        try {
            const init = await rt.init();
            if (!init.sources.tx) {
                console.log(`跳过（无 tx 源）：${file}`);
                rt.dispose();
                continue;
            }
            runtimes.push({ name: file.replace(/\.js$/, ""), rt });
            console.log(`就绪：${file}（${Object.keys(init.sources).join("/")}）`);
        } catch (e) {
            console.log(`跳过（初始化失败）：${file} — ${(e as Error).message}`);
            try {
                rt.dispose();
            } catch {
                /* ignore */
            }
        }
    }

    if (runtimes.length === 0) {
        console.error("没有可用音源");
        process.exit(1);
    }

    // 矩阵：songs × runtimes
    const matrix: ICell[][] = [];
    const unionHit: boolean[] = [];

    for (let si = 0; si < songs.length; si++) {
        const song = songs[si];
        const row: ICell[] = [];
        let hit = false;

        for (const { name, rt } of runtimes) {
            let cell: ICell = { ok: false, ms: 0 };
            for (const q of qualities) {
                const started = Date.now();
                try {
                    const res = await rt.call({
                        action: "musicUrl",
                        source: "tx",
                        quality: q,
                        musicInfo: buildMusicInfo(song),
                    });
                    const ms = Date.now() - started;
                    if (res.ok && typeof res.value === "string" && res.value.length > 0) {
                        cell = { ok: true, reason: q, ms };
                        break;
                    }
                    cell = {
                        ok: false,
                        reason: `${q}:空值`,
                        ms,
                    };
                } catch (e) {
                    const ms = Date.now() - started;
                    const msg = (e as Error)?.message || String(e);
                    cell = {
                        ok: false,
                        reason: `${q}:${msg.slice(0, 40)}`,
                        ms,
                    };
                }
                await sleep(300);
            }
            row.push(cell);
            if (cell.ok) hit = true;
            await sleep(250);
        }

        matrix.push(row);
        unionHit.push(hit);
        const marks = row.map((c) => (c.ok ? "✓" : "✗")).join(" ");
        console.log(`${String(si + 1).padStart(2)}. ${song.name.slice(0, 16).padEnd(18)} ${marks}  ${hit ? "联合命中" : "全失败"}`);
    }

    // 统计
    console.log("\n================ 统计 ================");
    runtimes.forEach(({ name }, ri) => {
        const hits = matrix.filter((row) => row[ri].ok).length;
        const avg = Math.round(
            matrix.reduce((sum, row) => sum + row[ri].ms, 0) / matrix.length,
        );
        console.log(
            `${name.slice(0, 22).padEnd(24)} ${hits}/${songs.length}  ${((hits / songs.length) * 100).toFixed(0)}%  平均 ${avg}ms`,
        );
    });
    const unionCount = unionHit.filter(Boolean).length;
    console.log(
        `\n联合命中（任一音源成功）：${unionCount}/${songs.length}  ${((unionCount / songs.length) * 100).toFixed(0)}%`,
    );

    for (const { rt } of runtimes) {
        try {
            rt.dispose();
        } catch {
            /* ignore */
        }
    }
}

main().catch((e) => {
    console.error("矩阵脚本异常：", e);
    process.exit(1);
});
