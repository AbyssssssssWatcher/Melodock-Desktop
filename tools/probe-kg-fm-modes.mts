/**
 * @file tools/probe-kg-fm-modes.mts
 * @description
 * 真网络探针（酷狗）：`personal_fm` �?`mode` / `song_pool_id` 是否真的影响回包�? * 以及包内 `fm_class`（`/v1/class_fm_song`）返回的真实结构（用于决定「场景」能否落地）�? *
 * 前置：`.tmp-probe/creds.json`（`node_modules\electron\dist\electron.exe tools\.probe-decrypt-creds.cjs`）�? * 用法：`npx tsx tools/probe-kg-fm-modes.mts`
 */

import fs from "node:fs";
import path from "node:path";

import { createDeviceStore, resolveDefaultDeviceFile } from "../src/main/remote-api/device-store";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const userDataDir = path.join(process.env.APPDATA || "", "MeloDock");

function readKgSession(): { cookie?: string; token?: string; userid?: string } | null {
    const fromEnv = process.env.MELODOCK_KG_COOKIE;
    const secretsFile = path.join(here, "..", ".tmp-probe", "creds.json");
    let payload: Record<string, unknown> | null = null;
    if (fromEnv && fromEnv.trim()) {
        payload = { cookie: fromEnv.trim() };
    } else if (fs.existsSync(secretsFile)) {
        const creds = JSON.parse(fs.readFileSync(secretsFile, "utf8")) as {
            creds?: Record<string, string>;
        };
        const plain = creds.creds?.kg;
        if (typeof plain === "string") {
            payload = (JSON.parse(plain) as { payload?: Record<string, unknown> }).payload ?? null;
        }
    }
    if (!payload) {
        return null;
    }
    return {
        cookie: typeof payload.cookie === "string" ? payload.cookie : undefined,
        token: typeof payload.token === "string" ? payload.token : undefined,
        userid: payload.userid != null ? String(payload.userid) : undefined,
    };
}

const session = readKgSession();
if (!session) {
    console.error("no kg credential");
    process.exit(1);
}

process.env.platform = "lite";
const { createRequire } = await import("node:module");
const requireCjs = createRequire(import.meta.url);
const api = requireCjs("kugoumusicapi") as Record<
    string,
    (params: Record<string, unknown>) => Promise<{ status?: number; body?: Record<string, unknown> }>
>;

const deviceStore = createDeviceStore({
    filePath: resolveDefaultDeviceFile(userDataDir),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
});
const identity = deviceStore.kugouIdentity();
const baseCookie: Record<string, string> = {
    KUGOU_API_PLATFORM: "lite",
    KUGOU_API_GUID: identity.guid,
    KUGOU_API_MID: identity.mid,
    KUGOU_API_DEV: identity.dev,
    KUGOU_API_MAC: identity.mac,
    KUGOU_API_WEBGL: identity.webgl,
};
if (identity.dfid) {
    baseCookie.dfid = identity.dfid;
}
if (session.userid) {
    baseCookie.userid = session.userid;
}
if (session.token) {
    baseCookie.token = session.token;
}

function summarize(body: unknown): unknown {
    const record = (body ?? {}) as Record<string, unknown>;
    const data = (record.data ?? {}) as Record<string, unknown>;
    const songList = Array.isArray(data.song_list) ? data.song_list : [];
    return {
        status: record.status ?? null,
        errcode: record.errcode ?? record.error_code ?? null,
        keys: Object.keys(record).slice(0, 12),
        dataKeys: Object.keys(data).slice(0, 20),
        songCount: songList.length,
        firstTitle: (songList[0] as Record<string, unknown> | undefined)?.filename ?? null,
    };
}

async function run(): Promise<void> {
    const report: Record<string, unknown> = { dfid: identity.dfid ? "present" : "missing", cases: {} };
    const cases = report.cases as Record<string, unknown>;

    for (const item of [
        { name: "normal/0", params: { action: "play", mode: "normal", song_pool_id: 0, remain_songcnt: 0 } },
        { name: "small/1", params: { action: "play", mode: "small", song_pool_id: 1, remain_songcnt: 0 } },
        { name: "peak/2", params: { action: "play", mode: "peak", song_pool_id: 2, remain_songcnt: 0 } },
    ]) {
        try {
            const answer = await api.personal_fm({ ...item.params, cookie: baseCookie });
            cases[item.name] = summarize(answer?.body);
        } catch (error) {
            cases[item.name] = { error: String((error as Error)?.message ?? error) };
        }
    }

    try {
        const answer = await api.fm_class({ cookie: baseCookie });
        report["fm_class_raw"] = JSON.stringify(answer?.body ?? null).slice(0, 3000);
        report["fm_class_keys"] = Object.keys((answer?.body ?? {}) as Record<string, unknown>);
    } catch (error) {
        report["fm_class_raw"] = { error: String((error as Error)?.message ?? error) };
    }

    console.log("[kg-fm-modes]", JSON.stringify(report, null, 2));
}

await run();
process.exit(0);