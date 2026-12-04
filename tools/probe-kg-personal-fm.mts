/**
 * 真网络探针：酷狗「私人 FM」—— 上游响应 vs `createKgAdapter().getPersonalFm()`。
 *
 * 用途：验证「上游 `data.song_list` 有歌 → 适配器 0 首」这个解析缺陷已修复
 * （`{ status, data: { song_list: [...] } }` 需要嵌套解包）。
 *
 * 凭证：`.tmp-probe/creds.json`（由 `node_modules\electron\dist\electron.exe tools\.probe-decrypt-creds.cjs`
 * 用 Electron `safeStorage` 解出，**用完必须删 `.tmp-probe/`**），或环境变量 `MELODOCK_KG_COOKIE`。
 *
 * 用法：`npx tsx tools/probe-kg-personal-fm.mts`
 */
import fs from "node:fs";
import path from "node:path";

import { createKgAdapter } from "../src/shared/platform-adapter/main/adapters/kg";
import { createKugouBridge, type IKugouSession } from "../src/main/remote-api";
import { createDeviceStore, resolveDefaultDeviceFile } from "../src/main/remote-api/device-store";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const userDataDir = path.join(process.env.APPDATA || "", "MeloDock");

/** 读 kg 明文凭证（优先环境变量） */
function readKgSession(): IKugouSession | null {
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
    const cookie = typeof payload.cookie === "string" ? payload.cookie : "";
    /** 从 cookie 串里取一个键 */
    const cookieValue = (key: string): string => {
        for (const part of cookie.split(";")) {
            const index = part.indexOf("=");
            if (index > 0 && part.slice(0, index).trim() === key) {
                return part.slice(index + 1).trim();
            }
        }
        return "";
    };
    const token = typeof payload.token === "string" && payload.token.trim()
        ? payload.token.trim()
        : cookieValue("token");
    const userid = payload.userid != null && String(payload.userid).trim()
        ? String(payload.userid).trim()
        : cookieValue("userid");
    return {
        token: token || undefined,
        userid: userid || undefined,
        cookie: cookie || undefined,
        nickname: typeof payload.nickname === "string" ? payload.nickname : undefined,
    };
}

const logger = {
    info: () => {},
    warn: (message: string) => console.warn("[warn]", message),
    error: (message: string) => console.error("[error]", message),
};

async function main(): Promise<void> {
    const session = readKgSession();
    if (!session) {
        console.error("没有 kg 凭证：先跑 decrypt 脚本或设置 MELODOCK_KG_COOKIE");
        process.exitCode = 1;
        return;
    }
    console.log(`[probe] 登录态：userid=${session.userid} tokenLen=${session.token?.length ?? 0}`);

    const bridge = createKugouBridge({
        deviceStore: createDeviceStore({
            filePath: resolveDefaultDeviceFile(userDataDir),
            logger,
        }),
        session: { get: async () => session, peek: () => session },
        logger,
    });

    const params = { action: "play", mode: "normal", song_pool_id: 0, remain_songcnt: 0 };
    const upstream = await bridge.request<unknown>("personal_fm", params);
    if (!upstream.ok) {
        console.log(`[upstream] ok=false code=${upstream.error.code} ${upstream.error.message}`);
        process.exitCode = 1;
        return;
    }
    const body = upstream.data as Record<string, unknown> | undefined;
    const nested = body?.data;
    const nestedSongList =
        nested && typeof nested === "object" && !Array.isArray(nested)
            ? (nested as Record<string, unknown>).song_list
            : undefined;
    const rawList = Array.isArray(nestedSongList)
        ? nestedSongList
        : Array.isArray(body?.song_list)
          ? (body?.song_list as unknown[])
          : Array.isArray(nested)
            ? nested
            : [];
    console.log(
        `[upstream] ok=true bodyKeys=${Object.keys(body ?? {}).join(",")} ` +
            `dataIsObject=${Boolean(nested && typeof nested === "object" && !Array.isArray(nested))} ` +
            `song_list=${Array.isArray(nestedSongList) ? nestedSongList.length : "n/a"} ` +
            `共 ${rawList.length} 首`,
    );
    const first = rawList[0] as Record<string, unknown> | undefined;
    if (first) {
        console.log(
            `[upstream] 首条字段：hash=${String(first.hash ?? "")} ` +
                `songname=${String(first.songname ?? "")} filename=${String(first.filename ?? "")} ` +
                `trans_param.union_cover=${String((first.trans_param as Record<string, unknown> | undefined)?.union_cover ?? "")}`,
        );
    }

    const adapter = createKgAdapter({
        remoteBridge: (platform) => (platform === "kugou" ? bridge : null),
        logger,
    });
    const songs = await adapter.getPersonalFm({ limit: 10 });
    console.log(`[adapter] getPersonalFm → ${songs.length} 首`);
    for (const song of songs.slice(0, 5)) {
        console.log(
            `  ${song.title} | ${song.artist} | album=${song.album ?? "-"} | ` +
                `artwork=${song.artwork ?? "(空)"} | ${song.duration}s | id=${song.id.slice(0, 12)}…`,
        );
    }
    if (songs.length === 0 && rawList.length > 0) {
        process.exitCode = 2;
    }
}

main().catch((error) => {
    console.error("[probe] 失败", error);
    process.exitCode = 1;
});