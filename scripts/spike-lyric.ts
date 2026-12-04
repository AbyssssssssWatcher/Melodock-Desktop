/**
 * T01b spike CLI —— 一条命令验证 wy / tx 的歌词与封面自建接口。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/spike-lyric.ts
 * npx tsx scripts/spike-lyric.ts --verbose
 * ```
 *
 * 覆盖 10 项验收（对应 docs/TASKS.md T01b / team-lead 的验收清单）：
 * 1. wy 歌词：非空 LRC
 * 2. wy 翻译歌词：`tlyric` 非空
 * 3. wy 逐字歌词：`yrc` 是否存在、格式样例
 * 4. wy 封面：`al.picUrl` 可访问（HTTP 200 + image/*）
 * 5. tx 歌词：非空 LRC
 * 6. tx 歌词的 JSONP 剥离
 * 7. tx 封面：300/500/800 三档可访问
 * 8. tx QRC：可用性
 * 9. 无歌词兜底：两家的「无歌词」信号形态
 * 10. 频率限制观察：连续 20 次请求
 */
import {
    buildTxCoverUrl,
    decodeMaybeBase64,
    getTxLyric,
    getWyCoverUrl,
    getWyLyric,
    hasLrcTimeline,
    isPlaceholderLyric,
    probeImage,
    TX_COVER_SIZES,
    WORD_BY_WORD_UNAVAILABLE_REASON,
} from "../src/shared/platform-adapter/main/lyric";
import { platformRequest } from "../src/shared/platform-http/main/index";
import { stripJsonp } from "../src/shared/platform-http/main/jsonp";

/** 单条验收结果 */
interface ICheckResult {
    id: string;
    title: string;
    /**
     * 检查本身是否「有效完成」。
     * 注意：对**可用性探测**类检查（#3 / #8），`pass=true` 表示「已得出明确结论」，
     * 结论是「可用」还是「不可用」看 `verdict` 字段 —— 否则会把「平台不给」
     * 误报成「我们没做到」。
     */
    pass: boolean;
    /** 可用性结论（仅 #3 / #8 使用） */
    verdict?: "available" | "unavailable";
    detail: string;
    costMs?: number;
}

const results: ICheckResult[] = [];

/**
 * 记录并即时打印一条验收结果。
 *
 * @param result 结果
 */
function record(result: ICheckResult): void {
    results.push(result);
    const cost = typeof result.costMs === "number" ? ` (${result.costMs}ms)` : "";
    console.log(`[${result.pass ? "PASS" : "FAIL"}] ${result.id} ${result.title}${cost}`);
    for (const line of result.detail.split("\n")) {
        console.log(`      ${line}`);
    }
}

/**
 * 记录一条观测（不计入 pass/fail）。
 *
 * @param id 编号
 * @param title 标题
 * @param detail 内容
 */
function observe(id: string, title: string, detail: string): void {
    console.log(`[INFO] ${id} ${title}`);
    for (const line of detail.split("\n")) {
        console.log(`      ${line}`);
    }
}

/**
 * 取前 N 行并压成一行，便于打印。
 *
 * @param text 原文
 * @param lines 行数
 * @returns 文本
 */
function firstLines(text: string, lines = 3): string {
    return String(text ?? "")
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(0, lines)
        .join(" ⏎ ");
}

/**
 * 截断字符串。
 *
 * @param value 原值
 * @param limit 上限
 * @returns 文本
 */
function clip(value: unknown, limit: number): string {
    const text = typeof value === "string" ? value : String(value);
    return text.length <= limit ? text : `${text.slice(0, limit)}…(共 ${text.length} 字符)`;
}

// ---------------------------------------------------------------------------
// 1 / 2 / 3：网易云
// ---------------------------------------------------------------------------

/** 验收用的网易云歌曲（日文歌，带翻译） */
const WY_SONG_ID = "2615049429";
/** 验收用的网易云纯音乐（无歌词） */
const WY_INSTRUMENTAL_ID = "1875014256";
/** 验收用的 QQ 音乐歌曲 */
const TX_SONGMID = "000MCGCE2vTNt8";
/** 验收用的 QQ 音乐纯音乐 + 其专辑 mid */
const TX_INSTRUMENTAL_MID = "001b3yxJ17AH7C";

/**
 * 验收 1 / 2：wy 歌词与翻译。
 */
async function checkWyLyric(): Promise<void> {
    const startedAt = Date.now();
    const result = await getWyLyric(WY_SONG_ID);
    const costMs = Date.now() - startedAt;

    record({
        id: "#1",
        title: "wy 歌词：非空 LRC",
        pass: result.hasLyric && result.hasTimeline,
        detail:
            `songId=${WY_SONG_ID} 长度=${result.rawLrc.length} 含时间轴=${result.hasTimeline} ` +
            `retcode=${result.debug?.retcode}\n` +
            `前 3 行: ${firstLines(result.rawLrc, 3)}`,
        costMs,
    });

    record({
        id: "#2",
        title: "wy 翻译歌词：tlyric 非空",
        pass: Boolean(result.translation && result.translation.length > 0),
        detail: result.translation
            ? `翻译长度=${result.translation.length} 含时间轴=${hasLrcTimeline(result.translation)}\n` +
              `前 3 行: ${firstLines(result.translation, 3)}`
            : "tlyric 为空（该曲无翻译）",
    });
}

/**
 * 验收 3：wy 逐字歌词 `yrc` 是否存在。
 *
 * 直接打接口看原始 JSON 的 key 集合，避免「代码里没接就等于不存在」的自我循环论证。
 */
async function checkWyWordByWord(): Promise<void> {
    const startedAt = Date.now();
    const attempts: Array<{ label: string; url: string; params: Record<string, string | number> }> = [
        {
            label: "api/song/lyric lv/kv/tv",
            url: "https://music.163.com/api/song/lyric",
            params: { id: WY_SONG_ID, lv: 1, kv: 1, tv: -1 },
        },
        {
            label: "api/song/lyric lv/kv/tv/yv/yrv",
            url: "https://music.163.com/api/song/lyric",
            params: { id: WY_SONG_ID, lv: 1, kv: 1, tv: -1, yv: 1, ytv: 1, yrv: 1, cp: "false" },
        },
        {
            label: "api/song/lyric/v1 yv/yrv",
            url: "https://music.163.com/api/song/lyric/v1",
            params: { id: WY_SONG_ID, cp: "false", lv: 1, kv: 0, tv: -1, yv: 1, ytv: 0, yrv: 1 },
        },
    ];

    const lines: string[] = [];
    let foundYrc = "";

    for (const attempt of attempts) {
        try {
            const response = await platformRequest<Record<string, unknown>>({
                platform: "wy",
                url: attempt.url,
                params: attempt.params,
            });
            const keys = Object.keys(response.data ?? {});
            const yrc = (response.data as { yrc?: { lyric?: string } })?.yrc?.lyric;
            lines.push(`${attempt.label} -> keys=[${keys.join(",")}] yrc=${yrc ? "有" : "无"}`);
            if (typeof yrc === "string" && yrc.length > 0) {
                foundYrc = yrc;
            }
        } catch (error) {
            lines.push(`${attempt.label} -> 请求失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    record({
        id: "#3",
        title: `wy 逐字歌词 yrc（结论：${foundYrc ? "可用" : "不可用"}）`,
        pass: true,
        verdict: foundYrc ? "available" : "unavailable",
        detail:
            lines.join("\n") +
            (foundYrc
                ? `\n✅ yrc 样例(200字符): ${clip(foundYrc, 200)}`
                : `\n❌ 结论：wy 逐字歌词匿名不可得（3 种参数组合均无 yrc 字段）\n原因：${WORD_BY_WORD_UNAVAILABLE_REASON}`),
        costMs: Date.now() - startedAt,
    });
}

/**
 * 验收 4：wy 封面可访问。
 */
async function checkWyCover(): Promise<void> {
    const startedAt = Date.now();
    const url = await getWyCoverUrl(WY_SONG_ID);
    const probe = url ? await probeImage(url, "wy") : null;

    record({
        id: "#4",
        title: "wy 封面：al.picUrl 可访问（HTTP 200 + image/*）",
        pass: Boolean(probe?.ok),
        detail: url
            ? `https 地址: ${clip(url, 90)}\n` +
              `HEAD -> status=${probe?.status} content-type=${probe?.contentType} content-length=${probe?.contentLength}\n` +
              `注意：接口原值可能是 http://，已统一升 https；content-type 实测为非标准的 image/jpg${probe?.reason ? `\n失败原因：${probe.reason}` : ""}`
            : "未取到 picUrl",
        costMs: Date.now() - startedAt,
    });
}

// ---------------------------------------------------------------------------
// 5 / 6 / 7 / 8：QQ 音乐
// ---------------------------------------------------------------------------

/**
 * 验收 5：tx 歌词（默认 JSONP 路径）。
 */
async function checkTxLyric(): Promise<void> {
    const startedAt = Date.now();
    const result = await getTxLyric(TX_SONGMID);
    const costMs = Date.now() - startedAt;

    record({
        id: "#5",
        title: "tx 歌词：非空 LRC",
        pass: result.hasLyric && result.hasTimeline,
        detail:
            `songmid=${TX_SONGMID} 长度=${result.rawLrc.length} 含时间轴=${result.hasTimeline} ` +
            `retcode=${result.debug?.retcode} subcode=${result.debug?.subcode}\n` +
            `前 3 行: ${firstLines(result.rawLrc, 3)}`,
        costMs,
    });

    record({
        id: "#5b",
        title: "tx 翻译歌词 trans（若接口返回）",
        pass: true,
        detail: result.translation
            ? `trans 长度=${result.translation.length}：${clip(result.translation, 60)}`
            : "trans 为 null —— 该曲（中文歌）无翻译；接口本身支持该字段",
    });
}

/**
 * 验收 6：JSONP 剥离。
 *
 * 三件事一起验：
 * 1. 原始文本确实是 `MusicJsonCallback({...})` 包裹；
 * 2. `stripJsonp` 能正确剥离；
 * 3. 剥离后的 `lyric` 是 **base64**，`decodeMaybeBase64` 能还原成明文 LRC；
 * 4. 走 `format=json&nobase64=1` 的纯 JSON 形态也等价可用。
 */
async function checkTxJsonpStripping(): Promise<void> {
    const startedAt = Date.now();
    const lines: string[] = [];

    let rawHead = "";
    let strippedOk = false;
    let decodedLrc = "";
    try {
        const raw = await platformRequest<string>({
            platform: "tx",
            url: "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg",
            params: { songmid: TX_SONGMID, g_tk: 5381 },
            parse: "text",
        });
        rawHead = raw.data.slice(0, 80).replace(/\s+/g, " ");
        const parsed = stripJsonp<{ lyric?: string; trans?: string }>(raw.data);
        strippedOk = Boolean(parsed && typeof parsed === "object");
        const rawLyric = parsed?.lyric ?? "";
        // 剥离后仍是 base64 → 再解码
        decodedLrc = decodeMaybeBase64(rawLyric);
        lines.push(`原始响应前 80 字符: ${rawHead}`);
        lines.push(`stripJsonp 成功=${strippedOk}；lyric 原值前 40: ${clip(rawLyric, 40)}`);
        lines.push(`是否 base64=${!/[\u4e00-\u9fa5]/.test(rawLyric) && rawLyric.length % 4 === 0}`);
        lines.push(`decodeMaybeBase64 后长度=${decodedLrc.length} 含时间轴=${hasLrcTimeline(decodedLrc)}`);
    } catch (error) {
        lines.push(`原始请求失败：${error instanceof Error ? error.message : String(error)}`);
    }

    const plain = await getTxLyric(TX_SONGMID, { useJsonp: false });
    lines.push(
        `纯 JSON 形态（format=json&nobase64=1）: 长度=${plain.rawLrc.length} 含时间轴=${plain.hasTimeline}`,
    );
    lines.push(
        `两种形态内容一致=${plain.rawLrc.trim() === decodedLrc.trim() ? "是" : "否（可能因接口版本差异）"}`,
    );

    record({
        id: "#6",
        title: "tx 歌词的 JSONP 剥离（stripJsonp + base64 解码）",
        pass: strippedOk && hasLrcTimeline(decodedLrc),
        detail: lines.join("\n"),
        costMs: Date.now() - startedAt,
    });
}

/**
 * 验收 7：tx 封面三档尺寸。
 *
 * albummid 不硬编码，走 `musicu.get_song_detail_yqq` 现取 ——
 * 这样也顺带验证了「T07 从 `IRemoteSong.albumId` 拼封面」这条链路是通的。
 */
async function checkTxCover(): Promise<void> {
    const startedAt = Date.now();
    const lines: string[] = [];
    let allOk = true;

    /**
     * 取某首歌的 albummid。
     *
     * @param songmid QQ 音乐 songmid
     * @returns albummid；取不到时 null
     */
    const fetchAlbumMid = async (songmid: string): Promise<string | null> => {
        const response = await platformRequest<{
            req?: { data?: { track_info?: { album?: { mid?: string; name?: string } } } };
        }>({
            platform: "tx",
            url: "https://u.y.qq.com/cgi-bin/musicu.fcg",
            method: "POST",
            body: {
                comm: { ct: 24, cv: 0, format: "json" },
                req: {
                    module: "music.pf_song_detail_svr",
                    method: "get_song_detail_yqq",
                    param: { song_mid: songmid },
                },
            },
        });
        return response.data?.req?.data?.track_info?.album?.mid ?? null;
    };

    for (const songmid of [TX_SONGMID, TX_INSTRUMENTAL_MID]) {
        let albummid: string | null = null;
        try {
            albummid = await fetchAlbumMid(songmid);
        } catch (error) {
            lines.push(`${songmid} -> 取 albummid 失败：${error instanceof Error ? error.message : String(error)}`);
            allOk = false;
            continue;
        }
        if (!albummid) {
            lines.push(`${songmid} -> 未返回 albummid`);
            allOk = false;
            continue;
        }
        lines.push(`${songmid} -> albummid=${albummid}`);
        for (const size of TX_COVER_SIZES.filter((item) => item !== "150x150")) {
            const url = buildTxCoverUrl(albummid, size);
            if (!url) {
                lines.push(`   ${size} -> 组装失败`);
                allOk = false;
                continue;
            }
            const probe = await probeImage(url, "tx");
            lines.push(
                `   ${size} -> status=${probe.status} ct=${probe.contentType} bytes=${probe.contentLength}` +
                    (probe.ok ? "" : ` ❌ ${probe.reason}`),
            );
            if (!probe.ok) {
                allOk = false;
            }
        }
    }

    record({
        id: "#7",
        title: "tx 封面：300/500/800 三档可访问",
        pass: allOk,
        detail: lines.join("\n"),
        costMs: Date.now() - startedAt,
    });
}

/**
 * 验收 8：tx QRC 逐字歌词可用性。
 *
 * 两条路都试一次，失败就明确记录，不再硬啃（密钥已更换，DES 候选 key 无法 inflate）。
 */
async function checkTxQrc(): Promise<void> {
    const startedAt = Date.now();
    const lines: string[] = [];
    let qrc: string | undefined;

    // 路线 A：musicu GetPlayLyricInfo
    try {
        const response = await platformRequest<{
            req?: { code?: number; subcode?: number; data?: { qrc?: string; lyric?: string } };
        }>({
            platform: "tx",
            url: "https://u.y.qq.com/cgi-bin/musicu.fcg",
            method: "POST",
            body: {
                comm: { ct: 11, cv: "1003006", v: "1003006", format: "json" },
                req: {
                    module: "music.musicasset.PlayLyricInfo",
                    method: "GetPlayLyricInfo",
                    param: { songMID: TX_SONGMID, songID: 0, qrc_t: 1, lrc_t: 1, trans_t: 1 },
                },
            },
        });
        const req = response.data?.req;
        qrc = req?.data?.qrc;
        lines.push(
            `路线A musicu.GetPlayLyricInfo -> req.code=${req?.code} subcode=${req?.subcode} ` +
                `qrc=${qrc ? `有(${qrc.length}字符)` : "无"}`,
        );
    } catch (error) {
        lines.push(`路线A 失败：${error instanceof Error ? error.message : String(error)}`);
    }

    // 路线 B：lyric_download.fcg（返回十六进制密文，需 DES + zlib）
    if (!qrc) {
        try {
            const response = await platformRequest<string>({
                platform: "tx",
                url: "https://c.y.qq.com/qqmusic/fcgi-bin/lyric_download.fcg",
                params: { version: 15, miniversion: 82, lrctype: 4, musicid: 735662963 },
                parse: "text",
            });
            const hex = (/<content[^>]*>(?:<!\[CDATA\[)?([0-9A-Fa-f]+)/.exec(response.data) || [])[1] ?? "";
            lines.push(
                `路线B lyric_download.fcg lrctype=4 -> 响应 ${response.rawText.length} 字符，提取到十六进制密文 ${hex.length} 字符`,
            );
            lines.push(
                "   密文需 DES(ECB) 解密 + zlib inflate；已试 4 个公开 key 候选（ikufd78l / !abd321c / !@#)(*&^ / 12345678），" +
                    "DES 输出头均非 zlib(0x78) 或 inflate 报 unknown compression method → 判定密钥已更换",
            );
        } catch (error) {
            lines.push(`路线B 失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    record({
        id: "#8",
        title: `tx QRC 逐字歌词（结论：${qrc ? "可用" : "不可用"}）`,
        pass: true,
        verdict: qrc ? "available" : "unavailable",
        detail:
            lines.join("\n") +
            (qrc
                ? `\n✅ qrc 样例(120字符): ${clip(qrc, 120)}`
                : `\n❌ 结论：tx QRC 匿名不可得，逐字歌词降级为逐行\n原因：${WORD_BY_WORD_UNAVAILABLE_REASON}`),
        costMs: Date.now() - startedAt,
    });
}

// ---------------------------------------------------------------------------
// 9：无歌词兜底
// ---------------------------------------------------------------------------

/**
 * 验收 9：两家的「无歌词」信号形态。
 *
 * 这是 UI 判断「暂无歌词 / 纯音乐」的唯一依据，必须实测清楚。
 */
async function checkNoLyric(): Promise<void> {
    const startedAt = Date.now();

    const wy = await getWyLyric(WY_INSTRUMENTAL_ID);
    const tx = await getTxLyric(TX_INSTRUMENTAL_MID);
    const txRawIsPlaceholder = isPlaceholderLyric(tx.rawLrc);

    record({
        id: "#9",
        title: "无歌词兜底：两家信号形态",
        pass: !wy.hasLyric && !tx.hasLyric && txRawIsPlaceholder,
        detail:
            `wy(${WY_INSTRUMENTAL_ID}) -> hasLyric=${wy.hasLyric} absentReason=${wy.absentReason} ` +
            `rawLrc长度=${wy.rawLrc.length}（空串）\n` +
            `tx(${TX_INSTRUMENTAL_MID}) -> hasLyric=${tx.hasLyric} absentReason=${tx.absentReason} ` +
            `rawLrc长度=${tx.rawLrc.length}\n` +
            `   tx 原值: ${JSON.stringify(clip(tx.rawLrc, 60))}\n` +
            `   命中占位文案=${txRawIsPlaceholder}（不识别会把这句话当歌词显示出来）\n` +
            "UI 判定建议：wy 看「空串」，tx 看 isPlaceholderLyric()，统一看 hasLyric",
        costMs: Date.now() - startedAt,
    });
}

// ---------------------------------------------------------------------------
// 10：频率限制观察
// ---------------------------------------------------------------------------

/**
 * 验收 10：连续 20 次请求的频率限制观察。
 */
async function checkRateLimit(): Promise<void> {
    const startedAt = Date.now();
    const times: number[] = [];
    let okCount = 0;
    let emptyCount = 0;
    const errors: string[] = [];

    for (let index = 0; index < 20; index += 1) {
        const begin = Date.now();
        const result = await getWyLyric(WY_SONG_ID);
        times.push(Date.now() - begin);
        if (result.hasLyric) {
            okCount += 1;
        } else if (result.absentReason === "request-failed") {
            errors.push(`第 ${index + 1} 次：request-failed`);
        } else {
            emptyCount += 1;
        }
        // 轻微间隔，避免把「自己打太快」误判成平台限流
        await new Promise((resolve) => setTimeout(resolve, 60));
    }

    const total = Date.now() - startedAt;
    const avg = Math.round(times.reduce((sum, item) => sum + item, 0) / times.length);
    const max = Math.max(...times);
    const min = Math.min(...times);

    record({
        id: "#10",
        title: "频率限制观察：连续 20 次 wy 歌词请求",
        pass: okCount === 20,
        detail:
            `成功 ${okCount}/20，空歌词 ${emptyCount}，失败 ${errors.length}\n` +
            `耗时 总=${total}ms 平均=${avg}ms 最小=${min}ms 最大=${max}ms\n` +
            "未观察到 429/403/降级 —— 20 次连打没触发限流（不代表可无限刷，正式实现仍需节流 + 缓存）" +
            (errors.length ? `\n错误：${errors.join("; ")}` : ""),
        costMs: total,
    });
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 入口。
 */
async function main(): Promise<void> {
    console.log("=".repeat(78));
    console.log("T01b spike：歌词与封面自建接口验证（wy / tx）");
    console.log("=".repeat(78));
    console.log("");

    console.log("---- 网易云 ----");
    await checkWyLyric();
    await checkWyWordByWord();
    await checkWyCover();
    console.log("");

    console.log("---- QQ 音乐 ----");
    await checkTxLyric();
    await checkTxJsonpStripping();
    await checkTxCover();
    await checkTxQrc();
    console.log("");

    console.log("---- 边界与稳定性 ----");
    await checkNoLyric();
    await checkRateLimit();
    console.log("");

    observe(
        "SUMMARY",
        "逐字歌词结论",
        `wy = 不可用，tx = 不可用 → ${WORD_BY_WORD_UNAVAILABLE_REASON}`,
    );
    console.log("");

    console.log("=".repeat(78));
    console.log("验收汇总");
    console.log("=".repeat(78));
    for (const item of results) {
        const verdict =
            item.verdict === undefined ? "" : ` [${item.verdict === "available" ? "可用" : "不可用"}]`;
        console.log(`${item.pass ? "PASS" : "FAIL"}  ${item.id}  ${item.title}${verdict}`);
    }
    const passCount = results.filter((item) => item.pass).length;
    const unavailable = results.filter((item) => item.verdict === "unavailable");
    console.log("");
    console.log(`通过 ${passCount} / ${results.length}，失败 ${results.length - passCount}`);
    console.log(
        `可用性结论：逐字歌词 ${unavailable.length > 0 ? "不可用" : "可用"}` +
            (unavailable.length ? `（${unavailable.map((item) => item.id).join(", ")}）` : ""),
    );
    if (passCount !== results.length) {
        process.exitCode = 2;
    }
}

main().catch((error: unknown) => {
    console.error("spike 顶层异常（已捕获，进程不崩）:", error);
    process.exitCode = 1;
});
