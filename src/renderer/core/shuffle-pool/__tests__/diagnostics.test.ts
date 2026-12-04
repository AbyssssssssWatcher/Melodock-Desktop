/**
 * @file renderer/core/shuffle-pool/__tests__/diagnostics.test.ts
 * @description
 * 池子库故障的**取证字段**与**人话文案**（纯函数 + 注入环境，零浏览器 API）：
 *
 * - 错误分类：真机原文必须被认成「存储故障」，普通网络错误不能被误判；
 * - 取证字段：库名 / `error.name` / `error.message` / `onLine` / `databases()`
 *   列表 / 用量配额 / ISO 时间戳 / UA 一个不少，且**某一项失败不影响其它项**；
 * - 文案：存储故障**绝不**把 `UnknownError`、`backing store` 抛给用户。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/diagnostics.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    collectPoolDiagnostics,
    describeShuffleFailure,
    isPoolStorageError,
    POOL_STORAGE_HUMAN_MESSAGE,
    readErrorDetail,
    reportPoolDiagnostics,
    type IPoolDiagnosticsEnv,
} from "../diagnostics";

/** 真机（1.1.5，Windows）报障的原文，一个字都不要改 */
const REAL_WORLD_MESSAGE =
    "UnknownError Internal error opening backing store for indexedDB.open. " +
    "UnknownError: Internal error opening backing store for indexedDB.open.";

/**
 * 造一个可控的取证环境。
 *
 * @param overrides 覆盖字段
 * @returns 取证环境
 */
function env(overrides: Partial<IPoolDiagnosticsEnv> = {}): IPoolDiagnosticsEnv {
    return {
        online: () => true,
        listDatabases: async () => ["melodock-shuffle-pool", "musicSheetDB"],
        estimate: async () => ({ usage: 1024, quota: 1024 * 1024 }),
        now: () => Date.UTC(2024, 0, 1, 0, 0, 0),
        userAgent: () => "MeloDock-Test/1.1.5",
        ...overrides,
    };
}

/**
 * 造一个带 name / message 的错误。
 *
 * @param name 名字
 * @param message 原文
 * @returns 错误
 */
function namedError(name: string, message: string): Error {
    const error = new Error(message);
    error.name = name;
    return error;
}

test("[DX1] 分类：真机原文 / indexedDB / DatabaseClosedError 都算存储故障", () => {
    assert.equal(isPoolStorageError(namedError("UnknownError", REAL_WORLD_MESSAGE)), true);
    assert.equal(
        isPoolStorageError(namedError("UnknownError", "indexedDB.open failed")),
        true,
    );
    assert.equal(
        isPoolStorageError(namedError("DatabaseClosedError", "Database has been closed")),
        true,
    );
    assert.equal(
        isPoolStorageError(namedError("QuotaExceededError", "The quota has been exceeded")),
        true,
    );
});

test("[DX2] 分类：网络 / 普通异常不能被误判成存储故障", () => {
    assert.equal(isPoolStorageError(namedError("TypeError", "Failed to fetch")), false);
    assert.equal(isPoolStorageError(namedError("Error", "")), false);
    assert.equal(isPoolStorageError(undefined), false);
    assert.equal(isPoolStorageError(null), false);
    assert.equal(isPoolStorageError("boom"), false);
});

test("[DX3] 文案：存储故障只说人话，不暴露英文原名", () => {
    const text = describeShuffleFailure(
        namedError("UnknownError", REAL_WORLD_MESSAGE),
        "加载刷歌队列",
    );
    assert.equal(text, POOL_STORAGE_HUMAN_MESSAGE);
    assert.equal(text.includes("UnknownError"), false);
    assert.equal(text.toLowerCase().includes("indexeddb"), false);
    assert.equal(text.toLowerCase().includes("backing store"), false);
});

test("[DX4] 文案：普通异常保留原文，空原文给通用兜底", () => {
    assert.equal(
        describeShuffleFailure(namedError("Error", "平台连接超时"), "补充刷歌队列"),
        "补充刷歌队列失败：平台连接超时",
    );
    assert.equal(
        describeShuffleFailure(undefined, "加载刷歌队列"),
        "加载刷歌队列失败，请稍后重试",
    );
    assert.equal(
        describeShuffleFailure(namedError("Error", "   "), "加载刷歌队列"),
        "加载刷歌队列失败，请稍后重试",
    );
});

test("[DX5] 文案：超长原文截到 120 字（平台报错偶尔会把整段 HTML 塞进 message）", () => {
    const text = describeShuffleFailure(
        namedError("Error", "x".repeat(400)),
        "加载刷歌队列",
    );
    // 前缀 + 120 字 + 省略号
    assert.equal(text.startsWith("加载刷歌队列失败："), true);
    assert.equal(text.endsWith("…"), true);
    assert.equal(text.length <= "加载刷歌队列失败：".length + 121, true);
});

test("[DX6] readErrorDetail：字符串 / 无 message / undefined 都能给出可用字段", () => {
    assert.deepEqual(readErrorDetail("boom"), { name: "Error", message: "boom" });
    assert.deepEqual(readErrorDetail(namedError("AbortError", "aborted")), {
        name: "AbortError",
        message: "aborted",
    });
    // 没有 message 的对象：至少能区分出类型（不能返回空字符串）
    const odd = readErrorDetail({ name: "Weird" });
    assert.equal(odd.name, "Error");
    assert.equal(odd.message.includes("Object"), true);
    assert.equal(readErrorDetail(undefined).message.includes("Undefined"), true);
});

test("[DX7] 取证：字段齐全（库名 / 错误 / onLine / databases / 配额 / 时间戳 / UA）", async () => {
    const diagnostics = await collectPoolDiagnostics(
        "melodock-shuffle-pool",
        namedError("UnknownError", REAL_WORLD_MESSAGE),
        "open",
        env(),
    );

    assert.equal(diagnostics.dbName, "melodock-shuffle-pool");
    assert.equal(diagnostics.phase, "open");
    assert.equal(diagnostics.errorName, "UnknownError");
    assert.equal(diagnostics.errorMessage, REAL_WORLD_MESSAGE);
    assert.equal(diagnostics.online, true);
    assert.deepEqual(diagnostics.databases, ["melodock-shuffle-pool", "musicSheetDB"]);
    assert.equal(diagnostics.usageBytes, 1024);
    assert.equal(diagnostics.quotaBytes, 1024 * 1024);
    assert.equal(diagnostics.timestamp, "2024-01-01T00:00:00.000Z");
    assert.equal(diagnostics.userAgent, "MeloDock-Test/1.1.5");
});

test("[DX8] 取证：databases() 不可用 → null（**不是空数组**，两者结论不同）", async () => {
    const diagnostics = await collectPoolDiagnostics(
        "melodock-shuffle-pool",
        namedError("UnknownError", REAL_WORLD_MESSAGE),
        "open",
        env({ listDatabases: async () => null }),
    );
    assert.equal(diagnostics.databases, null);
});

test("[DX9] 取证：任一环境读取抛错都不影响其它字段，也不向外抛", async () => {
    const diagnostics = await collectPoolDiagnostics(
        "melodock-shuffle-pool",
        namedError("UnknownError", REAL_WORLD_MESSAGE),
        "rebuild",
        env({
            online: () => {
                throw new Error("navigator 不可用");
            },
            listDatabases: async () => {
                throw new Error("databases 不可用");
            },
            estimate: async () => {
                throw new Error("estimate 不可用");
            },
            now: () => {
                throw new Error("时间不可用");
            },
            userAgent: () => {
                throw new Error("UA 不可用");
            },
        }),
    );

    assert.equal(diagnostics.phase, "rebuild");
    assert.equal(diagnostics.errorName, "UnknownError");
    assert.equal(diagnostics.online, null);
    assert.equal(diagnostics.databases, null);
    assert.equal(diagnostics.usageBytes, null);
    assert.equal(diagnostics.quotaBytes, null);
    assert.equal(diagnostics.timestamp, "");
    assert.equal(diagnostics.userAgent, "");
});

test("[DX10] 取证：databases() 顺序被规整（同一份数据多次取证结果可比对）", async () => {
    const diagnostics = await collectPoolDiagnostics(
        "melodock-shuffle-pool",
        namedError("UnknownError", REAL_WORLD_MESSAGE),
        "open",
        env({ listDatabases: async () => ["zzz", "aaa", ""] }),
    );
    assert.deepEqual(diagnostics.databases, ["aaa", "zzz"]);
});

test("[DX11] 上报：Node 环境（没有 window）不抛错、也不尝试 IPC", async () => {
    const diagnostics = await collectPoolDiagnostics(
        "melodock-shuffle-pool",
        namedError("UnknownError", REAL_WORLD_MESSAGE),
        "open",
        env(),
    );

    const originalWarn = console.warn;
    const warned: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
        warned.push(args);
    };
    try {
        await reportPoolDiagnostics(diagnostics);
    } finally {
        console.warn = originalWarn;
    }

    // 至少留下了一条本地 warn（主日志通道在 Node 里不存在）
    assert.equal(warned.length, 1);
    assert.equal(String(warned[0][0]).includes("[shuffle-pool]"), true);
});
