/**
 * @file tools/folia-spike/melo-subsonic-server.ts
 * @description
 * 资料库联调夹具：把 `res/folia` 静态托管起来，并用**真实的** `main/folia/subsonic.ts`
 * 应答 `/rest/*`，数据是一份手写快照。
 *
 * 用途：不启动 Electron 也能验证「Folia 的 `?melo=library` 是否真的落在 Navi 页签、
 * 书库墙是否铺满专辑、专辑页是否有曲目」。真机上唯一的差别是快照由渲染进程推送。
 *
 * 运行：`node node_modules/tsx/dist/cli.mjs tools/folia-spike/melo-subsonic-server.ts`
 * 然后开 `http://127.0.0.1:8896/index.html?melo=library`。
 */

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";

import {
    buildSubsonicBody,
    resolveCoverUrl,
    resolveStreamUrl,
    type IMeloLibrarySnapshot,
} from "../../src/main/folia/subsonic";

const PORT = Number(process.env.PORT || 8896);
const ROOT = normalize(join(process.cwd(), "res", "folia"));

/** 一张 1×1 的纯色 PNG：当封面用，避免夹具依赖外网 */
const PLACEHOLDER_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

const SONGS = [
    ["晴天", "周杰伦", 269],
    ["稻香", "周杰伦", 223],
    ["后来", "刘若英", 300],
    ["可惜不是你", "梁静茹", 268],
    ["Yellow", "Coldplay", 266],
    ["Fix You", "Coldplay", 295],
    ["夜空中最亮的星", "逃跑计划", 252],
    ["海阔天空", "Beyond", 326],
] as const;

const snapshot: IMeloLibrarySnapshot = {
    name: "MeloDock",
    albums: [
        {
            id: "al:sheet-a",
            name: "华语循环",
            artist: "MeloDock",
            cover: "http://127.0.0.1:9/cover-a.png",
            songIds: ["s0", "s1", "s2", "s3"],
        },
        {
            id: "al:sheet-b",
            name: "深夜摇滚",
            artist: "MeloDock",
            cover: "http://127.0.0.1:9/cover-b.png",
            songIds: ["s4", "s5"],
        },
        {
            id: "al:sheet-c",
            name: "跑步",
            artist: "MeloDock",
            cover: "http://127.0.0.1:9/cover-c.png",
            songIds: ["s6", "s7"],
        },
    ],
    songs: SONGS.map(([title, artist, duration], index) => {
        const albumId = index < 4 ? "al:sheet-a" : index < 6 ? "al:sheet-b" : "al:sheet-c";
        return {
            id: `s${index}`,
            title,
            artist,
            album: albumId === "al:sheet-a" ? "华语循环" : albumId === "al:sheet-b" ? "深夜摇滚" : "跑步",
            albumId,
            duration,
            track: index + 1,
        };
    }),
};

const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
};

const server = createServer((request, response) => {
    const url = new URL(request.url || "/", `http://127.0.0.1:${PORT}`);
    response.setHeader("Access-Control-Allow-Origin", "*");

    if (url.pathname.startsWith("/rest/")) {
        const method = url.pathname.slice("/rest/".length).replace(/\.view$/, "");
        const params: Record<string, string> = {};
        url.searchParams.forEach((value, key) => {
            params[key] = value;
        });

        if (method === "getCoverArt") {
            if (!resolveCoverUrl(snapshot, params.id || "")) {
                response.writeHead(404);
                response.end("no cover");
                return;
            }
            response.writeHead(200, { "Content-Type": "image/png" });
            response.end(PLACEHOLDER_PNG);
            return;
        }
        if (method === "stream") {
            if (!resolveStreamUrl(snapshot, params.id || "")) {
                response.writeHead(404);
                response.end("no stream");
                return;
            }
        }

        // biome-ignore lint: 夹具里打印每个方法就够定位了
        console.log("[rest]", method, JSON.stringify(params));
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(
            JSON.stringify({
                "subsonic-response": {
                    status: "ok",
                    version: "1.16.1",
                    type: "MeloDock",
                    serverVersion: "1.0.0",
                    openSubsonic: false,
                    ...buildSubsonicBody(snapshot, method, params),
                },
            }),
        );
        return;
    }

    if (url.pathname.startsWith("/melo/")) {
        console.log("[host]", url.pathname, request.method);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end('{"ok":true}');
        return;
    }

    const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const filePath = normalize(join(ROOT, relative));
    if (filePath !== ROOT && !filePath.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) {
        response.writeHead(403);
        response.end("forbidden");
        return;
    }

    readFile(filePath)
        .then((data) => {
            response.writeHead(200, { "Content-Type": MIME[extname(filePath).toLowerCase()] || "application/octet-stream" });
            response.end(data);
        })
        .catch(() => {
            response.writeHead(404);
            response.end("not found");
        });
});

server.listen(PORT, "127.0.0.1", () => {
    console.log(`[melo-subsonic] http://127.0.0.1:${PORT}/index.html?melo=library`);
});
