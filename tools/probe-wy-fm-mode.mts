/**
 * @file tools/probe-wy-fm-mode.mts
 * @description
 * 真网络探针：网易云 `weapi/v1/radio/get` 是否接受 `mode` / `submode` 参数
 * （对应上游 `/personal/fm/mode?mode=&submode=`）。
 *
 * 前置：先跑 `node_modules\electron\dist\electron.exe tools\.probe-decrypt-creds.cjs`
 * 生成 `.tmp-probe/creds.json`（本机 wy 明文 cookie）。
 *
 * 用法：`npx tsx tools/probe-wy-fm-mode.mts`
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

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

interface Case {
    name: string;
    payload: Record<string, unknown>;
}

const cases: Case[] = [
    { name: "default", payload: { limit: 3 } },
    { name: "FAMILIAR", payload: { mode: "FAMILIAR" } },
    { name: "EXPLORE", payload: { mode: "EXPLORE" } },
    { name: "SCENE_RCMD+CURE", payload: { mode: "SCENE_RCMD", submode: "CURE" } },
    { name: "PUZZLE_MODE_RCMD", payload: { mode: "PUZZLE_MODE_RCMD" } },
];

async function run(): Promise<void> {
    const report: Record<string, unknown> = { csrf: csrf ? "present" : "missing", cases: {} };
    const casesReport = report.cases as Record<string, unknown>;

    for (const item of cases) {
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
                parsed = { raw: text.slice(0, 200) };
            }
            const data = Array.isArray(parsed.data) ? parsed.data : [];
            casesReport[item.name] = {
                http: response.status,
                code: parsed.code ?? null,
                msg: parsed.msg ?? parsed.message ?? null,
                count: data.length,
                firstTitle:
                    (data[0] as { name?: string } | undefined)?.name ??
                    (data[0] as { song?: { name?: string } } | undefined)?.song?.name ??
                    null,
                hasMore: parsed.more ?? parsed.hasMore ?? null,
            };
        } catch (error) {
            casesReport[item.name] = { error: String((error as Error)?.message ?? error) };
        }
    }

    console.log("[wy-fm-mode]", JSON.stringify(report, null, 2));
}

await run();
process.exit(0);