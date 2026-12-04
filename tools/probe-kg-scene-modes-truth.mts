/**
 * @file tools/probe-kg-scene-modes-truth.mts
 * @description
 * 真网络探针（一次性）：酷狗「私人 FM 模式」与「场景音乐」是否**内容真的能区分**。
 *
 * 背景（用户真机反馈）：酷狗「场景」播放内容与分类对不上 → 要求剔除所有场景与分类，
 * 只保留默认模式（small / peak 若真能区分可留）。本探针逐项拉样本打印歌名 + 歌手，
 * 用真实数据判断 (1) 私人 FM 三模式是否真的不同 (2) 场景内容是否与场景名相符。
 *
 * 前置：先跑 `node_modules\electron\dist\electron.exe tools\.probe-decrypt-creds.cjs`
 * 用法：`npx tsx tools/probe-kg-scene-modes-truth.mts`
 */
import fs from "node:fs";
import path from "node:path";

import { createKgAdapter } from "../src/shared/platform-adapter/main/adapters/kg";
import { createKugouBridge, type IKugouSession } from "../src/main/remote-api";
import { createDeviceStore, resolveDefaultDeviceFile } from "../src/main/remote-api/device-store";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const userDataDir = path.join(process.env.APPDATA || "", "MeloDock");

function readKgSession(): IKugouSession | null {
    const secretsFile = path.join(here, "..", ".tmp-probe", "creds.json");
    if (!fs.existsSync(secretsFile)) {
        return null;
    }
    const creds = JSON.parse(fs.readFileSync(secretsFile, "utf8")) as {
        creds?: Record<string, string>;
    };
    const plain = creds.creds?.kg;
    if (typeof plain !== "string") {
        return null;
    }
    const payload = (JSON.parse(plain) as { payload?: Record<string, unknown> }).payload ?? null;
    if (!payload) {
        return null;
    }
    const cookie = typeof payload.cookie === "string" ? payload.cookie : "";
    const cookieValue = (key: string): string => {
        for (const part of cookie.split(";")) {
            const index = part.indexOf("=");
            if (index > 0 && part.slice(0, index).trim() === key) {
                return part.slice(index + 1).trim();
            }
        }
        return "";
    };
    const token =
        typeof payload.token === "string" && payload.token.trim() ? payload.token.trim() : cookieValue("token");
    const userid =
        payload.userid != null && String(payload.userid).trim()
            ? String(payload.userid).trim()
            : cookieValue("userid");
    return { token: token || undefined, userid: userid || undefined, cookie: cookie || undefined };
}

const logger = {
    info: () => {},
    warn: (m: string) => console.warn("[warn]", m),
    error: (m: string) => console.error("[error]", m),
};

async function main(): Promise<void> {
    const session = readKgSession();
    if (!session) {
        console.error("没有 kg 凭证：先跑 decrypt 脚本");
        process.exitCode = 1;
        return;
    }
    const bridge = createKugouBridge({
        deviceStore: createDeviceStore({ filePath: resolveDefaultDeviceFile(userDataDir), logger }),
        session: { get: async () => session, peek: () => session },
        logger,
    });
    const adapter = createKgAdapter({ remoteBridge: (p) => (p === "kugou" ? bridge : null), logger });

    const cases = [
        { name: "模式 normal(发现)", opts: { mode: "normal", limit: 10 } },
        { name: "模式 small(小众)", opts: { mode: "small", limit: 10 } },
        { name: "模式 peak(30秒)", opts: { mode: "peak", limit: 10 } },
        { name: "场景 1(助眠专区)", opts: { mode: "SCENE", scene: "1", limit: 10 } },
        { name: "场景 17(车载专区)", opts: { mode: "SCENE", scene: "17", limit: 10 } },
        { name: "场景 26(心情专区)", opts: { mode: "SCENE", scene: "26", limit: 10 } },
        { name: "场景 3(运动专区)", opts: { mode: "SCENE", scene: "3", limit: 10 } },
    ];
    const report: Record<string, unknown> = {};
    for (const item of cases) {
        try {
            const songs = await adapter.getPersonalFm(item.opts);
            report[item.name] = {
                count: songs.length,
                songs: songs.map((s) => ({ title: s.title, artist: s.artist ?? null })),
            };
        } catch (error) {
            report[item.name] = { error: String((error as Error)?.message ?? error) };
        }
    }
    console.log("[kg-scene-modes-truth]", JSON.stringify(report, null, 2));
}

main()
    .catch((e) => {
        console.error("[probe] 失败", e);
        process.exitCode = 1;
    })
    .finally(() => {
        process.exit(process.exitCode ?? 0);
    });
