/**
 * @file tools/probe-wy-scenes-truth.mts
 * @description
 * 真网络探针（一次性）：网易云 `weapi/v1/radio/get` 的「场景 / 模式」是否**内容真的符合分类**。
 *
 * 背景：用户真机反馈「切『日语』『国风』场景，播的却是英文歌，对不上分类」。
 * 参数生效（code:200、内容不同）≠ 内容符合场景语义 —— 本探针逐场景拉样本，
 * 打印歌名 + 歌手，用真实数据判断「日语 / 国风」等场景返回的歌是否真是对应语种 / 风格。
 *
 * 前置：先跑 `node_modules\electron\dist\electron.exe tools\.probe-decrypt-creds.cjs`
 *
 * 用法：`npx tsx tools/probe-wy-scenes-truth.mts`
 */

import fs from "node:fs";
import path from "node:path";

import { weapi } from "@shared/platform-adapter/main/wy-weapi";

const CREDS_FILE = path.resolve(import.meta.dirname, "..", ".tmp-probe", "creds.json");

function loadWyCookie(): string {
    const raw = JSON.parse(fs.readFileSync(CREDS_FILE, "utf8")) as {
        creds: Record<string, string | { error?: string }>;
    };
    const value = raw.creds.wy;
    if (typeof value !== "string") {
        throw new Error("no wy credential");
    }
    const envelope = JSON.parse(value) as { payload?: { cookie?: string } };
    const cookie = envelope.payload?.cookie;
    if (typeof cookie !== "string" || !cookie) {
        throw new Error("no wy cookie");
    }
    return cookie;
}

const cookie = loadWyCookie();
const csrf = /(?:^|;\s*)__csrf=([^;]+)/.exec(cookie)?.[1] ?? "";

interface ICase {
    name: string;
    payload: Record<string, unknown>;
}

/** 逐场景实测：优先测用户点名的「日语 / 国风」，再补 3 个语种 + 2 个心情/风格。 */
const cases: ICase[] = [
    { name: "默认(default)", payload: { limit: 10 } },
    { name: "日语 JAPANESE", payload: { mode: "SCENE_RCMD", submode: "JAPANESE", limit: 10 } },
    { name: "国风 GUOFENG", payload: { mode: "SCENE_RCMD", submode: "GUOFENG", limit: 10 } },
    { name: "欧美 ENGLISH", payload: { mode: "SCENE_RCMD", submode: "ENGLISH", limit: 10 } },
    { name: "华语 CHINESE", payload: { mode: "SCENE_RCMD", submode: "CHINESE", limit: 10 } },
    { name: "粤语 YUEYU", payload: { mode: "SCENE_RCMD", submode: "YUEYU", limit: 10 } },
    { name: "治愈 CURE", payload: { mode: "SCENE_RCMD", submode: "CURE", limit: 10 } },
    { name: "伤感 NIGHT_EMO", payload: { mode: "SCENE_RCMD", submode: "NIGHT_EMO", limit: 10 } },
    { name: "FAMILIAR", payload: { mode: "FAMILIAR", limit: 10 } },
    { name: "EXPLORE", payload: { mode: "EXPLORE", limit: 10 } },
    { name: "PUZZLE_MODE_RCMD", payload: { mode: "PUZZLE_MODE_RCMD", limit: 10 } },
];

interface ISongLite {
    name?: string;
    ar?: Array<{ name?: string }>;
    al?: { name?: string };
}

async function fetchCase(item: ICase): Promise<unknown> {
    const payload = { ...item.payload, csrf_token: csrf };
    const { params, encSecKey } = weapi(payload);
    const body = new URLSearchParams({ params, encSecKey }).toString();
    try {
        const response = await fetch(
            `https://music.163.com/weapi/v1/radio/get?csrf_token=${encodeURIComponent(csrf)}`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "User-Agent":
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36",
                    Referer: "https://music.163.com/",
                    Cookie: cookie,
                },
                body,
            },
        );
        const text = await response.text();
        let parsed: Record<string, unknown> = {};
        try {
            parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
            return { raw: text.slice(0, 200) };
        }
        const data = Array.isArray(parsed.data) ? (parsed.data as ISongLite[]) : [];
        return {
            http: response.status,
            code: parsed.code ?? null,
            count: data.length,
            songs: data.map((s) => ({
                title: s?.name ?? null,
                artist: Array.isArray(s?.ar) ? s.ar.map((a) => a?.name).filter(Boolean).join("/") : null,
                album: s?.al?.name ?? null,
            })),
        };
    } catch (error) {
        return { error: String((error as Error)?.message ?? error) };
    }
}

async function run(): Promise<void> {
    const report: Record<string, unknown> = { csrf: csrf ? "present" : "missing", cases: {} };
    const casesReport = report.cases as Record<string, unknown>;
    for (const item of cases) {
        casesReport[item.name] = await fetchCase(item);
    }
    console.log("[wy-scenes-truth]", JSON.stringify(report, null, 2));
}

await run();
process.exit(0);
