/**
 * @file main/__tests__/qq-api-manager.test.ts
 * @description
 * QQ 音乐 API 子进程管理的**纯函数**单测（P0-1）。
 *
 * 守三件真机踩出来的事：
 *
 * 1. **端口与 base URL**：上游只认 `PORT`，宿主必须在 spawn 前把端口定死并传下去；
 *    非法端口一律回 0，绝不悄悄退回 3200（会和别的进程抢端口）。
 * 2. **环境变量**：`NODE_ENV` / `JEST_WORKER_ID` 会让上游进 test 运行时（不 listen、
 *    `server = null`），`NODE_TLS_REJECT_UNAUTHORIZED=0` 会被子进程继承并静默关掉
 *    证书校验。三者都必须从继承环境里删掉，同时补上 `ELECTRON_RUN_AS_NODE` / `CI`。
 * 3. **环形日志**：stderr 是「只留最近 50 行」的诊断窗口，ready 超时要把这几行拼出来。
 *
 * **不在这里真起子进程**：子进程要连 QQ 服务器、还要 20s 超时兜底，会让单测变成
 * 网络测试；真实链路由 `resources/qq-api/index.cjs` 单独验证（见任务回报）。
 *
 * 运行：`npx tsx --test src/main/__tests__/qq-api-manager.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    buildQqApiBaseUrl,
    buildQqApiChildEnv,
    buildQqApiResourceCandidates,
    createQqApiRingLog,
    ensureQqApiAuthSecret,
    normalizeQqApiPort,
    resolveQqApiResourceDir,
} from "../qq-api/manager";

test("normalizeQqApiPort：合法端口原样返回（字符串 / 数字 / 带空格）", () => {
    assert.equal(normalizeQqApiPort("19863"), 19863);
    assert.equal(normalizeQqApiPort(19863), 19863);
    assert.equal(normalizeQqApiPort(" 8080 "), 8080);
    assert.equal(normalizeQqApiPort("65535"), 65535);
    assert.equal(normalizeQqApiPort("1"), 1);
});

test("normalizeQqApiPort：非法值一律 0（不偷偷回退默认端口）", () => {
    assert.equal(normalizeQqApiPort(""), 0);
    assert.equal(normalizeQqApiPort("0"), 0);
    assert.equal(normalizeQqApiPort(0), 0);
    assert.equal(normalizeQqApiPort("-1"), 0);
    assert.equal(normalizeQqApiPort("65536"), 0);
    assert.equal(normalizeQqApiPort("abc"), 0);
    assert.equal(normalizeQqApiPort("1.5"), 0);
    assert.equal(normalizeQqApiPort(null), 0);
    assert.equal(normalizeQqApiPort(undefined), 0);
    assert.equal(normalizeQqApiPort(NaN), 0);
});

test("buildQqApiBaseUrl：拼 127.0.0.1，非法端口回空串", () => {
    assert.equal(buildQqApiBaseUrl(19863), "http://127.0.0.1:19863");
    assert.equal(buildQqApiBaseUrl(1), "http://127.0.0.1:1");
    // 空串是「未启动」的信号：调用方据此直接跳过代理，而不是去连 127.0.0.1:0
    assert.equal(buildQqApiBaseUrl(0), "");
    assert.equal(buildQqApiBaseUrl(-1), "");
});

test("buildQqApiResourceCandidates：开发态在前、打包态在后", () => {
    const candidates = buildQqApiResourceCandidates("D:\\app", "D:\\app-resources");
    assert.deepEqual(candidates, [
        join("D:\\app", "resources", "qq-api"),
        join("D:\\app-resources", "qq-api"),
    ]);
    // 没有 resourcesPath 时只有开发态候选
    assert.deepEqual(buildQqApiResourceCandidates("D:\\app"), [join("D:\\app", "resources", "qq-api")]);
});

test("buildQqApiResourceCandidates：cwd 兜底排在打包态之前，且与 appPath 重复时去重", () => {
    const withCwd = buildQqApiResourceCandidates("D:\\app", "D:\\res", "D:\\workdir");
    assert.deepEqual(withCwd, [
        join("D:\\app", "resources", "qq-api"),
        join("D:\\workdir", "resources", "qq-api"),
        join("D:\\res", "qq-api"),
    ]);
    // dev 下 appPath 与 cwd 通常是同一个目录：不能出现重复候选（错误信息会变得难读）
    assert.deepEqual(buildQqApiResourceCandidates("D:\\app", "D:\\res", "D:\\app"), [
        join("D:\\app", "resources", "qq-api"),
        join("D:\\res", "qq-api"),
    ]);
});

test("resolveQqApiResourceDir：取第一个真实存在的目录（开发态优先）", () => {
    const appPath = join("D:", "proj", "mf-desktop");
    const resourcesPath = join("D:", "proj", "mf-desktop", "out", "MeloDock-win32-x64", "resources");
    const devDir = join(appPath, "resources", "qq-api");
    const packagedDir = join(resourcesPath, "qq-api");

    assert.equal(
        resolveQqApiResourceDir({ appPath, resourcesPath, exists: (target) => target === devDir }),
        devDir,
        "开发态存在时必须用开发态",
    );
    assert.equal(
        resolveQqApiResourceDir({
            appPath,
            resourcesPath,
            exists: (target) => target === packagedDir,
        }),
        packagedDir,
        "开发态不存在时回落到 resourcesPath（打包）",
    );
    assert.equal(
        resolveQqApiResourceDir({ appPath, resourcesPath, exists: () => false }),
        null,
        "都不存在时回 null，由调用方给出带候选路径的错误",
    );

    // 开发态兜底：appPath 判错（某些 forge 版本）时，cwd 仍能命中项目根
    const cwd = join("D:", "proj", "mf-desktop");
    const cwdDir = join(cwd, "resources", "qq-api");
    assert.equal(
        resolveQqApiResourceDir({
            appPath: join("D:", "wrong"),
            cwd,
            exists: (target) => target === cwdDir,
        }),
        cwdDir,
    );
});

test("buildQqApiChildEnv：删掉会把上游带进 test 运行时 / 关掉证书校验的继承项", () => {
    const baseEnv: NodeJS.ProcessEnv = {
        PATH: "C:\\Windows",
        NODE_ENV: "test",
        JEST_WORKER_ID: "1",
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
        KEEP_ME: "yes",
    };

    const env = buildQqApiChildEnv(baseEnv, {
        port: 19863,
        authPath: "C:\\userData\\qq-api\\auth-session.json",
        authSecret: "deadbeef",
        deviceStatePath: "C:\\userData\\qq-api\\qq-device.json",
    });

    assert.equal(env.NODE_ENV, undefined, "NODE_ENV 必须删掉，否则上游不 listen");
    assert.equal(env.JEST_WORKER_ID, undefined, "JEST_WORKER_ID 同样会让上游判定为 test");
    assert.equal(
        env.NODE_TLS_REJECT_UNAUTHORIZED,
        undefined,
        "机器级关证书校验的开关不能被继承",
    );

    assert.equal(env.ELECTRON_RUN_AS_NODE, "1", "打包后没有独立 node，只能让 exe 跑成 node");
    assert.equal(env.CI, "1", "CI=1 阻止上游自动打开 API Explorer");
    assert.equal(env.MELO_QQ_API_PORT, "19863");
    assert.equal(env.MELO_QQ_AUTH_PATH, "C:\\userData\\qq-api\\auth-session.json");
    assert.equal(env.MELO_QQ_AUTH_SECRET, "deadbeef");
    assert.equal(
        env.MELO_QQ_DEVICE_STATE_PATH,
        "C:\\userData\\qq-api\\qq-device.json",
        "设备指纹必须外置到 userData，否则资源目录只读 / 全用户共用一台设备",
    );

    // 其余环境必须原样继承（PATH 没了子进程连 node 都起不来）
    assert.equal(env.PATH, "C:\\Windows");
    assert.equal(env.KEEP_ME, "yes");

    // 不修改入参：调用方可能还要用 process.env
    assert.equal(baseEnv.NODE_ENV, "test");
});

test("buildQqApiChildEnv：没有登录态路径时不下发相关变量（避免空字符串覆盖上游默认值）", () => {
    const env = buildQqApiChildEnv({}, {
        port: 1234,
        authPath: null,
        authSecret: null,
        deviceStatePath: null,
    });
    assert.equal(env.MELO_QQ_API_PORT, "1234");
    assert.equal("MELO_QQ_AUTH_PATH" in env, false);
    assert.equal("MELO_QQ_AUTH_SECRET" in env, false);
    assert.equal("MELO_QQ_DEVICE_STATE_PATH" in env, false);
});

test("createQqApiRingLog：只保留最近 N 行", () => {
    const log = createQqApiRingLog(50);
    for (let index = 0; index < 60; index++) {
        log.push(`line-${index}`);
    }
    const lines = log.lines();
    assert.equal(lines.length, 50);
    assert.equal(lines[0], "line-10");
    assert.equal(lines[49], "line-59");
    assert.equal(log.text().split("\n").length, 50);
});

test("createQqApiRingLog：一次到达的片段按行切分，丢掉空行", () => {
    const log = createQqApiRingLog(10);
    log.push("a\r\nb\n\nc");
    assert.deepEqual(log.lines(), ["a", "b", "c"]);
    // 空片段是常态（流结束时会有），不能产生空行
    log.push("");
    assert.equal(log.lines().length, 3);
});

test("createQqApiRingLog：容量非法时至少留 1 行（而不是退化成无限增长）", () => {
    const log = createQqApiRingLog(0);
    log.push("first");
    log.push("second");
    assert.deepEqual(log.lines(), ["second"]);
});

test("ensureQqApiAuthSecret：首次生成、之后复用（换密钥会让旧凭证解不开）", () => {
    const dir = mkdtempSync(join(tmpdir(), "melo-qq-api-secret-"));
    const secretPath = join(dir, "nested", "session-secret.txt");
    try {
        const first = ensureQqApiAuthSecret(secretPath);
        assert.match(first, /^[0-9a-f]{64}$/);
        // 已落盘：重启后再读必须是同一个密钥
        assert.equal(ensureQqApiAuthSecret(secretPath), first);
        assert.equal(readFileSync(secretPath, "utf8").trim(), first);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});