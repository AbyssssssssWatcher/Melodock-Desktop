/**
 * @file 设备标识：格式校验 + 明文持久化 + 登出不清
 * @description
 * 运行：`npx tsx --test src/main/remote-api/__tests__/device-store.test.ts`
 *
 * 设备 id 的格式是**包的硬校验**，不是我们的偏好：
 * - 波点：`/^[a-f0-9]{32}$/`，不符直接 `throw new TypeError(...)`；
 * - 汽水：`isQishuiDeviceId()`，且 `createQishuiApi` 还要求
 *   `sessions.deviceId === deviceId`（两处必须是同一个值）。
 *
 * 所以这两个断言失败时，桥是**完全不可用**的 —— 不是降级，是彻底起不来。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    createDeviceStore,
    isValidBodianDeviceId,
    isValidKugouDfid,
    isValidQishuiDeviceId,
    resolveDefaultDeviceFile,
} from "../device-store";
import { createRecordingLogger } from "./helpers";

/**
 * 造一个临时目录（每个用例独立）。
 *
 * @returns 目录路径 + 清理函数
 */
function tempDir(): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "melo-remote-api-"));
    return {
        dir,
        cleanup: () => {
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

test("[device-store] 波点设备 id 必须是 32 位小写 hex（与包内 TypeError 条件一致）", () => {
    assert.equal(isValidBodianDeviceId("0123456789abcdef0123456789abcdef"), true);
    assert.equal(isValidBodianDeviceId("0123456789ABCDEF0123456789ABCDEF"), false, "大写不行");
    assert.equal(isValidBodianDeviceId("0123456789abcdef0123456789abcde"), false, "31 位不行");
    assert.equal(isValidBodianDeviceId("0123456789abcdef0123456789abcdef0"), false, "33 位不行");
    assert.equal(isValidBodianDeviceId(""), false);
    assert.equal(isValidBodianDeviceId(undefined), false);
    assert.equal(isValidBodianDeviceId(12345), false);
});

test("[device-store] 汽水设备 id 用包自己的校验函数", () => {
    const module = require("qishui-music-api") as { createQishuiDeviceId: () => string };
    const generated = module.createQishuiDeviceId();
    assert.equal(isValidQishuiDeviceId(generated), true);
    assert.equal(isValidQishuiDeviceId(""), false);
    assert.equal(isValidQishuiDeviceId("has space in it"), false);
    assert.equal(isValidQishuiDeviceId(undefined), false);
});

test("[device-store] 酷狗 dfid 只做形态约束（去空白后可打印、长度合理）", () => {
    assert.equal(isValidKugouDfid("2f4a9c1e8b7d3a5f6c0b1d2e3f4a5b6c"), true);
    assert.equal(isValidKugouDfid("  dfid-with-dashes-0001  "), true);
    assert.equal(isValidKugouDfid("short"), false);
    assert.equal(isValidKugouDfid("has space inside here"), false);
    assert.equal(isValidKugouDfid(""), false);
});

test("[device-store] 首次调用生成并落盘，第二次启动读到同一份（登出不清）", () => {
    const { dir, cleanup } = tempDir();
    try {
        const filePath = resolveDefaultDeviceFile(dir);
        const first = createDeviceStore({ filePath, logger: createRecordingLogger() });
        const bodianId = first.bodianDeviceId();
        const qishuiId = first.qishuiDeviceId();
        const kugou = first.kugouIdentity();

        assert.equal(isValidBodianDeviceId(bodianId), true);
        assert.equal(isValidQishuiDeviceId(qishuiId), true);
        assert.equal(kugou.dfid, "", "首次生成时还没注册，dfid 必须为空");

        // 第二个实例（等价于重启）
        const second = createDeviceStore({ filePath, logger: createRecordingLogger() });
        assert.equal(second.bodianDeviceId(), bodianId);
        assert.equal(second.qishuiDeviceId(), qishuiId);
        assert.deepEqual(second.kugouIdentity(), kugou);

        // dfid 落盘后同样能读回
        second.setKugouDfid("kugou-dfid-abcdef01");
        const third = createDeviceStore({ filePath, logger: createRecordingLogger() });
        assert.equal(third.kugouIdentity().dfid, "kugou-dfid-abcdef01");
    } finally {
        cleanup();
    }
});

test("[device-store] 文件损坏 / 字段非法时自动重建，不抛错", () => {
    const { dir, cleanup } = tempDir();
    try {
        const filePath = resolveDefaultDeviceFile(dir);
        // `resolveDefaultDeviceFile` 带一层 `remote-api/` 子目录，测试里得先建出来
        mkdirSync(join(dir, "remote-api"), { recursive: true });
        writeFileSync(
            filePath,
            JSON.stringify({ version: 1, qishui: 42, bodian: "NOT-HEX", kugou: { dfid: 5 } }),
            "utf8",
        );
        const store = createDeviceStore({ filePath, logger: createRecordingLogger() });
        assert.equal(isValidBodianDeviceId(store.bodianDeviceId()), true);
        assert.equal(isValidQishuiDeviceId(store.qishuiDeviceId()), true);
        assert.equal(store.kugouIdentity().dfid, "");

        // 重建后的内容必须是可解析的合法 JSON
        const rewritten = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
        assert.equal(typeof rewritten.bodian, "string");
        assert.equal(typeof (rewritten.kugou as Record<string, unknown>).guid, "string");
    } finally {
        cleanup();
    }
});

test("[device-store] 完全不是 JSON 时也按空处理（启动路径绝不抛错）", () => {
    const { dir, cleanup } = tempDir();
    try {
        const filePath = resolveDefaultDeviceFile(dir);
        // `resolveDefaultDeviceFile` 带一层 `remote-api/` 子目录，测试里得先建出来
        mkdirSync(join(dir, "remote-api"), { recursive: true });
        writeFileSync(filePath, "}{ not json", "utf8");
        const store = createDeviceStore({ filePath, logger: createRecordingLogger() });
        assert.equal(isValidBodianDeviceId(store.bodianDeviceId()), true);
    } finally {
        cleanup();
    }
});

test("[device-store] 非法 dfid 被拒绝，不清掉已存的值", () => {
    const { dir, cleanup } = tempDir();
    try {
        const filePath = resolveDefaultDeviceFile(dir);
        const store = createDeviceStore({ filePath, logger: createRecordingLogger() });
        store.setKugouDfid("kugou-dfid-abcdef01");
        store.setKugouDfid("   ");
        // 传空白 = 清除（重注册前用），但传一个「格式非法」的值不应改动已有值
        assert.equal(store.kugouIdentity().dfid, "");
        store.setKugouDfid("kugou-dfid-abcdef02");
        store.setKugouDfid("bad value with spaces");
        assert.equal(store.kugouIdentity().dfid, "kugou-dfid-abcdef02");
    } finally {
        cleanup();
    }
});
