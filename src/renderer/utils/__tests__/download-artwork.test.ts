/**
 * @file utils/__tests__/download-artwork.test.ts
 * @description 「下载封面」纯函数与带注入依赖的完整流程单测（不起 Electron）。
 * 运行：`npx tsx --test src/renderer/utils/__tests__/download-artwork.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildArtworkSaveFileName,
    downloadArtworkWithDeps,
    resolveArtworkExtension,
    sanitizeArtworkFileName,
    type IDownloadArtworkDeps,
} from "../download-artwork";

test("文件名清理：非法字符替换、空值兜底 cover", () => {
    assert.equal(sanitizeArtworkFileName('a/b\\c:d*?"<>|'), "a_b_c_d______");
    assert.equal(sanitizeArtworkFileName("   "), "cover");
    assert.equal(sanitizeArtworkFileName(""), "cover");
});

test("扩展名：优先 URL 后缀", () => {
    assert.equal(resolveArtworkExtension("https://x/a/b.png?x=1"), "png");
    assert.equal(resolveArtworkExtension("https://x/a/b.webp"), "webp");
});

test("扩展名：URL 无后缀时用 content-type", () => {
    assert.equal(resolveArtworkExtension("https://x/cover", "image/jpeg"), "jpeg");
    assert.equal(
        resolveArtworkExtension("https://x/cover", "image/png; charset=utf-8"),
        "png",
    );
});

test("扩展名：都不认识时兜底 jpg", () => {
    assert.equal(resolveArtworkExtension("https://x/cover", null), "jpg");
    assert.equal(resolveArtworkExtension("", "application/octet-stream"), "jpg");
});

test("保存文件名 = 清理后的歌名 + 扩展名", () => {
    assert.equal(
        buildArtworkSaveFileName("晴天", "https://x/a.png"),
        "晴天.png",
    );
});

/** 造一套可观测的假依赖 */
function makeDeps(overrides: Partial<IDownloadArtworkDeps> = {}): {
    deps: IDownloadArtworkDeps;
    calls: {
        fetch: string[];
        save: number;
        write: Array<{ path: string; bytes: number }>;
        success: string[];
        error: string[];
    };
} {
    const calls = {
        fetch: [] as string[],
        save: 0,
        write: [] as Array<{ path: string; bytes: number }>,
        success: [] as string[],
        error: [] as string[],
    };
    const deps: IDownloadArtworkDeps = {
        fetch: async (url) => {
            calls.fetch.push(url);
            return {
                ok: true,
                status: 200,
                headers: { get: () => "image/png" },
                arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
            };
        },
        showSaveDialog: async () => {
            calls.save += 1;
            return { canceled: false, filePath: "C:/tmp/cover.png" };
        },
        writeFile: async (filePath, data) => {
            calls.write.push({ path: filePath, bytes: data.byteLength });
        },
        resolveDefaultPath: async (fileName) => `C:/pictures/${fileName}`,
        notifySuccess: (message) => calls.success.push(message),
        notifyError: (message) => calls.error.push(message),
        ...overrides,
    };
    return { deps, calls };
}

test("下载封面：成功时依次 fetch → 保存框 → 写文件", async () => {
    const { deps, calls } = makeDeps();
    const ok = await downloadArtworkWithDeps("https://x/a.png", "晴天", deps);
    assert.equal(ok, true);
    assert.deepEqual(calls.fetch, ["https://x/a.png"]);
    assert.equal(calls.save, 1);
    assert.deepEqual(calls.write, [{ path: "C:/tmp/cover.png", bytes: 4 }]);
    assert.equal(calls.success.length, 1);
    assert.equal(calls.error.length, 0);
});

test("下载封面：用户取消保存 → 不写文件、返回 false", async () => {
    const { deps, calls } = makeDeps({
        showSaveDialog: async () => ({ canceled: true }),
    });
    const ok = await downloadArtworkWithDeps("https://x/a.png", "晴天", deps);
    assert.equal(ok, false);
    assert.equal(calls.write.length, 0);
    // 取消不算失败，不提示错误
    assert.equal(calls.error.length, 0);
});

test("下载封面：空地址 → 直接错误提示，不发请求", async () => {
    const { deps, calls } = makeDeps();
    const ok = await downloadArtworkWithDeps("   ", "晴天", deps);
    assert.equal(ok, false);
    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.error.length, 1);
});

test("下载封面：HTTP 失败 → 错误提示且不写文件", async () => {
    const { deps, calls } = makeDeps({
        fetch: async (url) => {
            calls.fetch.push(url);
            return {
                ok: false,
                status: 500,
                headers: { get: () => null },
                arrayBuffer: async () => new ArrayBuffer(0),
            };
        },
    });
    const ok = await downloadArtworkWithDeps("https://x/a.png", "晴天", deps);
    assert.equal(ok, false);
    assert.equal(calls.write.length, 0);
    assert.equal(calls.error.length, 1);
});
