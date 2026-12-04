/**
 * @file main/qq-api/manager.ts
 * @description
 * 内置 QQ 音乐 API 子进程的生命周期管理（P0-1）。
 *
 * ## 背景
 *
 * `@yakult-green-tea/qq-music-api@3.3.6` 自带 Koa 服务、93 条 QQ 音乐路由，但它是
 * **「require 即 listen」** 的设计（`main = dist/src/app.js`，没有 `createApp()`），
 * 且 Node 18（Electron 25 内置）会因为缺 `globalThis.crypto` 让扫码链路 100% 失败。
 *
 * 所以这里的选择是：**把它当成黑盒子进程**，用 `resources/qq-api/index.cjs` 做入口
 * 处理掉四处踩坑（crypto 垫片 / PORT 先设后 require / 清 NODE_ENV / 显式退出），
 * 主进程只负责「找一个空闲端口 → spawn → 等 ready → 健康检查 → kill」。
 *
 * 本阶段**只做子进程管理 + 登录透传**：`/melo/qq/login/*` 转发到子进程，
 * 数据面（`/melo/provider/*`）留给 P0-2，本文件不碰任何业务数据。
 *
 * ## 为什么用 `ELECTRON_RUN_AS_NODE`
 *
 * 打包后没有独立 node 可执行文件，`process.execPath` 是 `MeloDock.exe`。
 * 设 `ELECTRON_RUN_AS_NODE=1` 后它按纯 Node 运行脚本 —— 代价是 Node 版本被锁在
 * Electron 内置的 18，于是 `index.cjs` 里的 webcrypto 垫片成了必需项。
 *
 * ## 单例与并发
 *
 * 整个应用只需要一个实例。`startIfNeeded()` / `ensureRunning()` 用 in-flight
 * Promise 去重（同 `folia/now-playing.ts` 里 `starting` 的写法）：Folia 页面可能
 * 同时打多个 `/melo/qq/login/*`，不能因此开出第二个服务。
 *
 * ## 资源目录
 *
 * | 运行形态 | 位置 |
 * | --- | --- |
 * | 开发（forge start） | `<appPath>/resources/qq-api` |
 * | 打包（extraResource） | `<process.resourcesPath>/qq-api` |
 *
 * 两者都用 `fs.existsSync` 实际探测，取存在的那个 —— 不靠 `app.isPackaged`
 * 猜（forge 开发态下它会给出误导性的值）。
 *
 * ## 单元测试约定
 *
 * 本模块**不在顶层 import electron / logger**：`__tests__/qq-api-manager.test.ts`
 * 只测下面那批纯函数，若顶层引入 electron 会让测试在 tsx 里拿不到 `app`。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";

/** 等到 `{type:'ready'}` 的最长时间（毫秒）。冷启动实测 400ms 上下，20s 是给慢盘的余量。 */
const READY_TIMEOUT_MS = 20_000;
/** 健康检查超时（毫秒） */
const HEALTH_TIMEOUT_MS = 3_000;
/** 收到 stop 后等它自己退的宽限期（毫秒），超时上 `taskkill`。 */
const STOP_GRACE_MS = 3_000;
/** 诊断日志环形缓冲的容量（行） */
const LOG_BUFFER_LINES = 50;
/** 子进程入口文件名（与 `resources/qq-api/package.json` 的 main 一致） */
const ENTRY_FILE = "index.cjs";
/** 会话注入 / 清除的 IPC 等待上限（毫秒） */
const SESSION_TIMEOUT_MS = 5_000;

/** 子 → 宿主 IPC 消息 */
export type QqApiChildMessage =
    | { type: "ready"; port: number }
    | { type: "error"; message: string }
    /** 会话注入成功：token 是**查找键**，不含票据 */
    | { type: "session-imported"; token: string; expiresAt: number; hasKey: boolean }
    | { type: "session-import-failed"; message: string }
    | { type: "session-cleared"; warning?: string };

/**
 * 注入给 qq-api 的 QQ 音乐凭证。
 *
 * 字段名照抄 `qq-music-api` 的 `isQqCredential`（`musicid` / `musickey` / `loginType`），
 * 由 MeloDock 的 tx 凭证（`musicId` / `musicKey` / `loginType`）映射而来。
 *
 * ⚠️ 只在主进程内存里流转：不落盘、不进日志、不跨 IPC 给渲染层。
 */
export interface IQqSessionCredential {
    /** 账号 id（QQ 音乐的 `musicid`，19 位） */
    musicid: string;
    /** QQ 音乐票据（`qm_keyst` / `qqmusic_key`，即 MD 的 `musicKey`） */
    musickey: string;
    /** 1 = QQ 扫码，2 = 微信 */
    loginType: number;
}

/** 注入结果 */
export interface IQqSessionResult {
    ok: boolean;
    /** `ok=false` 时的原因（不含凭证） */
    error?: string;
}

/** 运行中的子进程信息 */
export interface IQqApiRuntimeInfo {
    /** 实际监听端口 */
    port: number;
    /** `http://127.0.0.1:<port>` */
    baseUrl: string;
    /** 子进程 pid（诊断用；进程已退出时为 -1） */
    pid: number;
}

/** spawn 计划（全部来自探测结果，方便单测断言 env 构造） */
export interface IQqApiLaunchPlan {
    /** 空闲端口 */
    port: number;
    /** 入口脚本绝对路径 */
    entryPath: string;
    /** 子进程 cwd：指向资源目录。设备指纹不落在 cwd 下（见 deviceStatePath），
     * 这里保持资源目录是为了上游用相对路径读自己的 `config/` / `public/`。 */
    cwd: string;
    /** 登录态持久化文件（宿主 userData 下的 json） */
    authPath: string | null;
    /** 登录态加密密钥（宿主 userData 下持久化，重启后仍能解密） */
    authSecret: string | null;
    /**
     * 设备指纹文件（userData 下）。
     *
     * 上游默认写 `<cwd>/.auth-state/qq-device.json`，但 cwd 是随安装包分发的只读资源目录：
     * 写不进去会每次启动换一台设备，写得进去则等于所有用户共用同一台设备。必须外置。
     */
    deviceStatePath: string | null;
}

/** 环形日志（诊断用，只保留最近 N 行） */
export interface IQqApiRingLog {
    /** 追加一段输出（按行切分、去掉空行） */
    push(chunk: string): void;
    /** 当前缓冲（旧 → 新） */
    lines(): string[];
    /** 拼成多行文本 */
    text(): string;
}

/**
 * 创建一个环形日志缓冲。
 *
 * 子进程的 stdout/stderr 都是流，`data` 事件给的是**任意长度的片段**，可能一次半行、
 * 也可能一次几十行，所以这里先按换行切分再入队，保证「50 行」是 50 条可读日志。
 *
 * @param limit 最多保留的行数
 * @returns 环形日志
 */
export function createQqApiRingLog(limit = LOG_BUFFER_LINES): IQqApiRingLog {
    const capacity = Math.max(1, Math.trunc(limit) || 1);
    const buffer: string[] = [];
    return {
        push(chunk: string): void {
            if (!chunk) {
                return;
            }
            for (const raw of String(chunk).split(/\r?\n/)) {
                const line = raw.trimEnd();
                if (!line) {
                    continue;
                }
                buffer.push(line);
                if (buffer.length > capacity) {
                    buffer.splice(0, buffer.length - capacity);
                }
            }
        },
        lines(): string[] {
            return buffer.slice();
        },
        text(): string {
            return buffer.join("\n");
        },
    };
}

/**
 * 把环境变量里的端口值规整成合法端口。
 *
 * 非法值一律返回 0（=「没有可用端口」），由调用方决定报错还是重新探测 ——
 * 这里不做 `3200` 之类的默认回退：静默落到默认端口会和别的进程抢端口。
 *
 * @param value 原始值（string / number 都可能）
 * @returns 1..65535 的整数，非法时为 0
 */
export function normalizeQqApiPort(value: unknown): number {
    const port = typeof value === "number" ? value : Number(String(value ?? "").trim());
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return 0;
    }
    return port;
}

/**
 * 拼 base URL。
 *
 * @param port 端口
 * @returns `http://127.0.0.1:<port>`；端口非法时为空串
 */
export function buildQqApiBaseUrl(port: number): string {
    const normalized = normalizeQqApiPort(port);
    return normalized ? `http://127.0.0.1:${normalized}` : "";
}

/**
 * 资源目录候选（按优先级）。
 *
 * `cwd` 那一条是**开发态兜底**：`app.getAppPath()` 在 forge dev 下通常就是项目根，
 * 但不同 Electron / forge 版本对「app 目录」的判定不完全一致；cwd 由 forge 设为项目根，
 * 多列一条能避免「开发态永远找不到 resources/qq-api」这种一半场景失效的坑。
 *
 * @param appPath `app.getAppPath()`
 * @param resourcesPath `process.resourcesPath`（打包后才有意义）
 * @param cwd 进程工作目录（可选兜底）
 * @returns 候选绝对路径（开发态在前、去重）
 */
export function buildQqApiResourceCandidates(
    appPath: string,
    resourcesPath?: string,
    cwd?: string,
): string[] {
    const candidates = [join(appPath, "resources", "qq-api")];
    if (cwd) {
        candidates.push(join(cwd, "resources", "qq-api"));
    }
    if (resourcesPath) {
        candidates.push(join(resourcesPath, "qq-api"));
    }
    // 去重：dev 下 appPath 与 cwd 往往就是同一个目录
    return candidates.filter((candidate, index) => candidates.indexOf(candidate) === index);
}

/**
 * 探测真实存在的资源目录。
 *
 * @param options 探测参数
 * @param options.appPath `app.getAppPath()`
 * @param options.resourcesPath `process.resourcesPath`
 * @param options.cwd 进程工作目录（开发态兜底）
 * @param options.exists 存在性判断（默认 `fs.existsSync`，测试可注入）
 * @returns 命中的绝对路径；都不存在时为 null
 */
export function resolveQqApiResourceDir(options: {
    appPath: string;
    resourcesPath?: string;
    cwd?: string;
    exists?: (target: string) => boolean;
}): string | null {
    const exists = options.exists ?? existsSync;
    for (const candidate of buildQqApiResourceCandidates(
        options.appPath,
        options.resourcesPath,
        options.cwd,
    )) {
        if (exists(candidate)) {
            return candidate;
        }
    }
    return null;
}

/**
 * 构造子进程环境变量。
 *
 * 三个「必须删掉」的继承项，都是真机上踩出来的：
 *
 * - `NODE_ENV` / `JEST_WORKER_ID`：上游据此判断 test 运行时 → **不 listen**，`server` 为 null。
 *   `index.cjs` 里也会删一次，这里做双保险（父进程若在测试环境跑过，残留值会被直接带下去）。
 * - `NODE_TLS_REJECT_UNAUTHORIZED`：本机若设过 `0`，子进程会静默关掉证书校验（不安全），
 *   而 QQ 音乐接口全是 https，不该继承这种全局开关。
 *
 * @param baseEnv 基础环境（通常是 `process.env`）
 * @param plan 端口与登录态路径
 * @returns 新的环境对象（不修改入参）
 */
export function buildQqApiChildEnv(
    baseEnv: NodeJS.ProcessEnv,
    plan: Pick<IQqApiLaunchPlan, "port" | "authPath" | "authSecret" | "deviceStatePath">,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    delete env.NODE_ENV;
    delete env.JEST_WORKER_ID;
    delete env.NODE_TLS_REJECT_UNAUTHORIZED;

    env.ELECTRON_RUN_AS_NODE = "1";
    // 阻止上游自动打开 API Explorer（子进程里弹浏览器没人关得掉）
    env.CI = "1";
    env.MELO_QQ_API_PORT = String(normalizeQqApiPort(plan.port));
    if (plan.authPath) {
        env.MELO_QQ_AUTH_PATH = plan.authPath;
    }
    if (plan.authSecret) {
        env.MELO_QQ_AUTH_SECRET = plan.authSecret;
    }
    if (plan.deviceStatePath) {
        env.MELO_QQ_DEVICE_STATE_PATH = plan.deviceStatePath;
    }
    return env;
}

/**
 * 读取（或首次生成）登录态加密密钥。
 *
 * 上游的 `QQ_SESSION_SECRET` 是**解密已落盘凭证**的密钥：每次启动都换一个新密钥，
 * 上一次的 `auth-session.json` 就再也解不开了（表现＝「重启掉登录」）。
 * 所以第一次随机生成 32 字节并写到 userData，之后一直复用。
 *
 * @param secretPath 密钥文件路径
 * @returns 十六进制密钥；读且写都失败时退回一个进程内临时密钥
 */
export function ensureQqApiAuthSecret(secretPath: string): string {
    try {
        const existing = readFileSync(secretPath, "utf8").trim();
        if (existing.length >= 16) {
            return existing;
        }
    } catch {
        // 首次启动 / 文件不存在：继续往下生成
    }
    const secret = randomBytes(32).toString("hex");
    try {
        mkdirSync(dirname(secretPath), { recursive: true });
        writeFileSync(secretPath, secret, { encoding: "utf8" });
    } catch {
        // 落盘失败不该阻断启动：本次会话仍可用，只是下次要重新登录
    }
    return secret;
}

/**
 * 取一个空闲端口（由系统分配）。
 *
 * `listen(0)` 让内核挑端口，拿到后立刻关闭 —— 存在极小的「关闭到 spawn 之间被别人抢走」
 * 窗口，但这是本地单机服务，概率可以忽略；比写死 19863 之类的固定端口安全得多。
 *
 * @returns 空闲端口
 */
export function findFreePort(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const tester = createServer();
        tester.once("error", (error) => {
            reject(error);
        });
        tester.listen(0, "127.0.0.1", () => {
            const address = tester.address();
            const port = typeof address === "object" && address ? normalizeQqApiPort(address.port) : 0;
            tester.close(() => {
                if (port) {
                    resolve(port);
                } else {
                    reject(new Error("系统没有分配可用端口"));
                }
            });
        });
    });
}

/** 日志接口（只用到两个方法，避免顶层 import logger） */
interface IManagerLogger {
    logInfo: (message: string, extra?: unknown) => void;
    logError: (message: string, error: Error, extra?: unknown) => void;
}

/**
 * 懒加载宿主 logger。
 *
 * 顶层 `import logger from "@shared/logger/main"` 会把 electron 一并拉进单测进程，
 * 这里按需 require 并吞掉失败（没有 logger 时只是少了日志，不影响子进程管理）。
 *
 * @returns logger；不可用时 null
 */
function getLogger(): IManagerLogger | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- 刻意懒加载：顶层 import 会把 electron 带进单测进程
        const module = require("@shared/logger/main") as { default?: IManagerLogger } | undefined;
        return module?.default ?? null;
    } catch {
        return null;
    }
}

/**
 * 懒加载 electron 的 `app`。
 *
 * 必须懒加载：单测进程（tsx）里 `require("electron")` 返回的是可执行文件路径字符串，
 * 顶层解构会拿到 undefined，一旦模块顶层用到就整条导入链崩掉。
 *
 * @returns electron app；不在 Electron 主进程（例如单测）时为 null
 */
function getElectronApp(): { getAppPath: () => string; getPath: (name: "userData") => string } | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- 同上：单测进程里 electron 不可用
        const electron = require("electron") as { app?: { getAppPath: () => string; getPath: (name: "userData") => string } };
        return electron?.app ?? null;
    } catch {
        return null;
    }
}

/**
 * 等子进程回一条指定类型的 IPC 消息。
 *
 * 每次注入/清除都挂一次性监听，超时回 null —— 这样「子进程卡死」不会把调用方
 * （主进程里的登录同步）一起挂住。
 *
 * @param child 子进程
 * @param predicate 命中条件
 * @param timeoutMs 超时
 * @returns 命中的消息；超时为 null
 */
function waitForChildMessage(
    child: ChildProcess,
    predicate: (message: QqApiChildMessage) => boolean,
    timeoutMs: number,
): Promise<QqApiChildMessage | null> {
    return new Promise<QqApiChildMessage | null>((resolve) => {
        let settled = false;
        const finish = (value: QqApiChildMessage | null): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            child.off("message", onMessage);
            child.off("exit", onExit);
            resolve(value);
        };
        const onMessage = (raw: unknown): void => {
            const message = (raw ?? {}) as QqApiChildMessage;
            if (typeof message.type === "string" && predicate(message)) {
                finish(message);
            }
        };
        const onExit = (): void => finish(null);
        const timer = setTimeout(() => finish(null), timeoutMs);
        child.on("message", onMessage);
        child.once("exit", onExit);
    });
}

/**
 * QQ 音乐 API 子进程管理器（单例）。
 *
 * 生命周期：`startIfNeeded()` → spawn → `{type:'ready'}` → 对外提供 base URL；
 * 退出 / 重启走 `stop()`；`ensureRunning()` 在健康检查失败时自动重启一次。
 */
export class QqApiManager {
    private child: ChildProcess | null = null;

    private port = 0;

    /** in-flight 启动 Promise（并发去重） */
    private starting: Promise<IQqApiRuntimeInfo | null> | null = null;

    /**
     * 正在重启的 Promise（健康检查失败 → stop → start）。
     *
     * 首页四区会**并发**调 `ensureRunning()`；健康检查失败时如果各自 `stop()+start()`，
     * 就会出现「四个调用杀掉同一个 child、再各自起一个」的连环重启。这里同样用
     * in-flight Promise 去重。
     */
    private restarting: Promise<IQqApiRuntimeInfo | null> | null = null;

    /** 子进程 stdout/stderr 环形缓冲（最近 50 行，供诊断 / 报错拼接） */
    private readonly log = createQqApiRingLog(LOG_BUFFER_LINES);

    /**
     * 宿主注入的会话 token（`x-qq-session`）。
     *
     * 只是「服务端会话的查找键」，不含任何票据；请求时必须带，否则路由按匿名处理。
     */
    private sessionToken = "";

    /**
     * 最近一次注入的凭证（内存副本）。
     *
     * 用于「子进程崩溃重启后自动补一次注入」：崩溃重启会换掉内存里的 store，
     * 虽然文件仓库能恢复，但重新 issue 一把更稳（旧 token 可能已过期）。
     *
     * ⚠️ 只存在主进程内存里，不落盘、不进日志。
     */
    private lastCredential: IQqSessionCredential | null = null;

    /**
     * 当前 base URL。
     *
     * @returns `http://127.0.0.1:<port>`；未启动时为空串
     */
    getBaseUrl(): string {
        return this.child ? buildQqApiBaseUrl(this.port) : "";
    }

    /** 当前是否持有子进程（不代表健康） */
    isRunning(): boolean {
        return Boolean(this.child);
    }

    /** 诊断日志（旧 → 新） */
    getLogLines(): string[] {
        return this.log.lines();
    }

    /**
     * 当前会话 token（请求头 `x-qq-session` 用）。
     *
     * @returns token；没有会话时为空串
     */
    getSessionToken(): string {
        return this.sessionToken;
    }

    /** 是否持有宿主注入的会话 */
    hasSession(): boolean {
        return Boolean(this.sessionToken);
    }

    /**
     * 把 MD 的 QQ 音乐凭证注入子进程（唯一登录入口仍在 MD）。
     *
     * 子进程侧会调 `sessionResolver.issue()` 建一条服务端会话并落盘，回一个 token；
     * 之后的请求带 `x-qq-session: <token>` 就能拿到账号数据。
     *
     * @param credential 凭证（内存副本，不打印）
     * @param expiresAt 到期时间（可选；不给就按 musickey 寿命/24h 推算）
     * @returns 注入结果（失败只回原因，不带凭证）
     */
    async importSession(credential: IQqSessionCredential, expiresAt?: number): Promise<IQqSessionResult> {
        if (!credential?.musickey || !credential.musicid) {
            return { ok: false, error: "凭证缺少 musicid / musickey" };
        }
        const info = await this.startIfNeeded();
        const child = this.child;
        if (!info || !child) {
            return { ok: false, error: "QQ API 子进程未启动" };
        }

        const reply = waitForChildMessage(child, (message) => message.type === "session-imported" || message.type === "session-import-failed", SESSION_TIMEOUT_MS);
        try {
            child.send({
                type: "import-session",
                credential,
                ...(expiresAt ? { expiresAt } : {}),
            });
        } catch (error) {
            return { ok: false, error: `IPC 发送失败：${error instanceof Error ? error.message : String(error)}` };
        }

        const answer = await reply;
        if (!answer || answer.type !== "session-imported") {
            const reason =
                answer && answer.type === "session-import-failed"
                    ? answer.message
                    : answer
                        ? "子进程回了非预期消息"
                        : "子进程未在超时内回应";
            this.log.push(`[qq-api] session import failed: ${reason}`);
            /**
             * 失败只进环形缓冲的话，真机日志里一个字都没有 ——
             * 「MD 明明登录了，QQ 模式却读不到」时根本看不出是会话没注入。
             * 这里补一条主进程日志（只带原因，不带凭证）。
             */
            getLogger()?.logInfo("[qq-api] session import failed", { reason });
            return { ok: false, error: reason };
        }

        this.sessionToken = answer.token;
        this.lastCredential = { ...credential };
        // ⚠️ 只打长度与布尔位：musickey 永不进日志
        this.log.push(
            `[qq-api] session imported (hasKey=true, keyLength=${credential.musickey.length}, loginType=${credential.loginType})`,
        );
        getLogger()?.logInfo(
            `[qq-api] session imported (hasKey=true, keyLength=${credential.musickey.length}, loginType=${credential.loginType})`,
        );
        return { ok: true };
    }

    /**
     * 清除子进程里的会话（MD 登出时调用）。
     *
     * @returns 是否成功（失败也把本地 token 清掉，宁可 401 也不能继续读数据）
     */
    async clearSession(): Promise<IQqSessionResult> {
        this.lastCredential = null;
        const child = this.child;
        if (!child || child.exitCode !== null) {
            this.sessionToken = "";
            return { ok: true };
        }

        const reply = waitForChildMessage(child, (message) => message.type === "session-cleared", SESSION_TIMEOUT_MS);
        try {
            child.send({ type: "clear-session" });
        } catch {
            this.sessionToken = "";
            return { ok: true };
        }
        const answer = await reply;
        this.sessionToken = "";
        if (!answer) {
            return { ok: false, error: "子进程未在超时内确认清除" };
        }
        return { ok: true };
    }

    /** 运行信息；未启动时为 null */
    getRuntimeInfo(): IQqApiRuntimeInfo | null {
        if (!this.child || !this.port) {
            return null;
        }
        return {
            port: this.port,
            baseUrl: buildQqApiBaseUrl(this.port),
            pid: this.child.pid ?? -1,
        };
    }

    /**
     * 需要就启动（幂等 + 并发去重）。
     *
     * 已经持有子进程时**不做健康检查**，直接返回 —— 这是给「首屏按需拉起」用的，
     * 调用方要「保证可用」请用 {@link ensureRunning}。
     *
     * @returns 运行信息；启动失败为 null（不抛）
     */
    startIfNeeded(): Promise<IQqApiRuntimeInfo | null> {
        const info = this.getRuntimeInfo();
        if (info) {
            return Promise.resolve(info);
        }
        return this.startOnce();
    }

    /**
     * 保证在运行且健康（进程在、`/login/qr/key` 200）。
     *
     * 进程在但不健康 → 先 `stop()` 再来一次。并发调用共享同一次启动。
     *
     * @returns 运行信息；起不来为 null
     */
    async ensureRunning(): Promise<IQqApiRuntimeInfo | null> {
        if (this.starting) {
            return this.starting;
        }
        if (this.restarting) {
            return this.restarting;
        }
        if (this.child) {
            /**
             * 还没拿到端口 = 正在启动：等 in-flight 的启动，别健康检查。
             *
             * 这里踩过一次：首页四区在启动瞬间并发调 `ensureRunning()`，child 已经
             * `spawn` 但 `ready` 还没到（端口 0），`health()` 3s 超时后又 `stop()+start()`，
             * 结果把正在启动的子进程杀掉重启 —— 日志里就会看到成对的「已启动」。
             */
            if (!this.port) {
                return this.startIfNeeded();
            }
            if (await this.health()) {
                return this.getRuntimeInfo();
            }
            this.log.push("[qq-api] 健康检查失败，重启子进程");
            getLogger()?.logInfo("[qq-api] health check failed，重启子进程", { port: this.port });
            // 并发调用只允许一波重启（其余复用同一个 Promise）
            this.restarting = (async () => {
                await this.stop();
                return this.startOnce();
            })().finally(() => {
                this.restarting = null;
            });
            return this.restarting;
        }
        return this.startOnce();
    }

    /**
     * 健康检查：GET `/login/channels`（带 3s 超时）。
     *
     * 为什么**不用** `/login/qr/key`：那个端点会去拉上游 MQTT 会话，刚启动/刚注入凭证时
     * 可能 502 或 429（二维码本地退避），把「进程活着、HTTP 能应答」误判成「卡死」，
     * 于是 `ensureRunning()` 反复杀掉重启（实测一次启动里连着重启 4 次）。
     * `/login/channels` 只读运行时能力，纯本地应答 —— 这才是「进程是否还活着」的判据。
     *
     * 上游是否可用由业务请求自己判断（401/5xx 会走各自分支），不需要探活代劳。
     *
     * @returns 是否可用
     */
    async health(): Promise<boolean> {
        const baseUrl = this.getBaseUrl();
        if (!baseUrl) {
            return false;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
        try {
            const response = await fetch(`${baseUrl}/login/channels`, { signal: controller.signal });
            return response.ok;
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * 温和停止：先 IPC `{type:'stop'}`，宽限期后 `taskkill /F /T`，再 `kill()`。
     *
     * 上游 `server.close()` 后进程不会退出（keepAlive socket），所以必须走这一套。
     *
     * @returns 停止完成（无论子进程是否按预期退出）
     */
    async stop(): Promise<void> {
        const child = this.child;
        this.child = null;
        this.port = 0;
        if (!child || child.exitCode !== null || child.killed) {
            return;
        }

        const exited = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
        });

        try {
            if (child.connected) {
                child.send({ type: "stop" });
            }
        } catch {
            // IPC 已断：直接进 kill 路径
        }

        const timer = setTimeout(() => {
            this.terminate(child);
        }, STOP_GRACE_MS);

        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, STOP_GRACE_MS + 1_000))]);
        clearTimeout(timer);
    }

    /**
     * 立即杀掉（应用退出时用）。
     *
     * Electron 退出后没人再管这个孩子，`stop()` 的 3s 宽限期只会白等 —— 这里发完
     * IPC 直接 `kill()`，Windows 上再 `taskkill /T` 收一次进程树。
     */
    killNow(): void {
        const child = this.child;
        this.child = null;
        this.port = 0;
        if (!child || child.exitCode !== null) {
            return;
        }
        try {
            if (child.connected) {
                child.send({ type: "stop" });
            }
        } catch {
            // 忽略：马上硬杀
        }
        this.terminate(child);
    }

    /**
     * 启动一次（把并发调用折叠到同一个 Promise）。
     *
     * @returns 运行信息；失败为 null
     */
    private startOnce(): Promise<IQqApiRuntimeInfo | null> {
        if (this.starting) {
            return this.starting;
        }
        this.starting = this.spawnOnce()
            .catch((error: unknown) => {
                const failure = error instanceof Error ? error : new Error(String(error));
                const logger = getLogger();
                logger?.logError("[qq-api] 子进程启动失败（QQ 登录暂不可用）", failure, {
                    logs: this.log.lines(),
                });
                return null;
            })
            .finally(() => {
                this.starting = null;
            });
        return this.starting;
    }

    /**
     * 真正的那一次 spawn。
     *
     * @returns 运行信息
     */
    private async spawnOnce(): Promise<IQqApiRuntimeInfo> {
        const plan = await this.preparePlan();
        const logger = getLogger();

        const child = spawn(process.execPath, [plan.entryPath], {
            cwd: plan.cwd,
            env: buildQqApiChildEnv(process.env, plan),
            // 第 4 个 'ipc' 是 ready / stop 通道（没有它就只能靠轮询端口）
            stdio: ["ignore", "pipe", "pipe", "ipc"],
            windowsHide: true,
        });
        this.child = child;

        child.stdout?.on("data", (chunk: Buffer | string) => this.log.push(String(chunk)));
        child.stderr?.on("data", (chunk: Buffer | string) => this.log.push(String(chunk)));
        child.on("error", (error) => {
            this.log.push(`[qq-api] spawn error: ${error.message}`);
        });
        child.on("exit", (code, signal) => {
            this.log.push(`[qq-api] 子进程退出 code=${code} signal=${signal}`);
            getLogger()?.logInfo(`[qq-api] 子进程退出 code=${code} signal=${signal}`);
            if (this.child === child) {
                this.child = null;
                this.port = 0;
                // 进程没了，token 一定失效；清掉但**保留** lastCredential 供重启后补注入
                this.sessionToken = "";
            }
        });

        try {
            this.port = await this.waitReady(child, READY_TIMEOUT_MS);
        } catch (error) {
            this.log.push(`[qq-api] 未就绪：${error instanceof Error ? error.message : String(error)}`);
            if (this.child === child) {
                this.child = null;
                this.port = 0;
            }
            this.terminate(child);
            throw error;
        }

        logger?.logInfo(`[qq-api] 已启动 ${buildQqApiBaseUrl(this.port)} pid=${child.pid}`);

        /**
         * 崩溃重启后补一次会话注入。
         *
         * 文件仓库本来能恢复旧 token，但旧会话可能已过期；用内存里的凭证重新 issue
         * 一把最稳。失败不影响启动（provider 会走回落），只在日志里留一行。
         */
        if (this.lastCredential) {
            const result = await this.importSession(this.lastCredential);
            if (!result.ok) {
                this.log.push(`[qq-api] 重启后补注入失败：${result.error ?? "未知原因"}`);
            }
        }

        return {
            port: this.port,
            baseUrl: buildQqApiBaseUrl(this.port),
            pid: child.pid ?? -1,
        };
    }

    /**
     * 组装 spawn 计划（端口 / 资源目录 / 登录态路径）。
     *
     * @returns 计划
     */
    private async preparePlan(): Promise<IQqApiLaunchPlan> {
        const electronApp = getElectronApp();
        const appPath = electronApp?.getAppPath() ?? process.cwd();
        const resourceDir = resolveQqApiResourceDir({
            appPath,
            resourcesPath: process.resourcesPath,
            cwd: process.cwd(),
        });
        if (!resourceDir) {
            throw new Error(
                `找不到 QQ API 资源目录（已尝试 ${buildQqApiResourceCandidates(appPath, process.resourcesPath, process.cwd()).join(" / ")}）`,
            );
        }

        const userData = electronApp?.getPath("userData") ?? process.cwd();
        const authDir = join(userData, "qq-api");
        const port = await findFreePort();

        return {
            port,
            entryPath: join(resourceDir, ENTRY_FILE),
            cwd: resourceDir,
            authPath: join(authDir, "auth-session.json"),
            authSecret: ensureQqApiAuthSecret(join(authDir, "session-secret.txt")),
            // 设备指纹同样放 userData：资源目录是只读的（打包后在 Program Files），
            // 且在源码目录里落盘会被 extraResource 原样打包，等于所有用户共用一台设备。
            deviceStatePath: join(authDir, "qq-device.json"),
        };
    }

    /**
     * 等子进程报 `{type:'ready', port}`。
     *
     * 同时监听 `error` / `exit`：否则「包挂掉但没发 ready」会白等到超时。
     * 失败原因由 {@link startOnce} 连同 stderr 环形缓冲一起记日志 —— 真机上 502 的
     * 根因（crypto 缺失、端口被占、TLS）全在这几行里。
     *
     * @param child 子进程
     * @param timeoutMs 超时
     * @returns 实际监听端口
     */
    private waitReady(child: ChildProcess, timeoutMs: number): Promise<number> {
        return new Promise<number>((resolve, reject) => {
            let settled = false;
            let readyTimer: ReturnType<typeof setTimeout> | null = null;

            const finish = (error: Error | null, port = 0): void => {
                if (settled) {
                    return;
                }
                settled = true;
                if (readyTimer) {
                    clearTimeout(readyTimer);
                }
                child.off("message", onMessage);
                child.off("exit", onExit);
                child.off("error", onError);
                if (error) {
                    reject(error);
                } else {
                    resolve(port);
                }
            };

            const onMessage = (raw: unknown): void => {
                const message = (raw ?? {}) as Partial<QqApiChildMessage>;
                if (message.type === "ready") {
                    const port = normalizeQqApiPort(message.port);
                    if (port) {
                        finish(null, port);
                    } else {
                        finish(new Error("子进程报的端口不合法"));
                    }
                } else if (message.type === "error") {
                    finish(new Error(`子进程启动失败：${String(message.message ?? "")}`));
                }
            };

            const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
                finish(new Error(`子进程在 ready 之前退出（code=${code} signal=${signal}）`));
            };

            const onError = (error: Error): void => {
                finish(error);
            };

            readyTimer = setTimeout(() => {
                finish(new Error(`子进程 ${timeoutMs}ms 内未 ready`));
            }, timeoutMs);

            child.on("message", onMessage);
            child.once("exit", onExit);
            child.once("error", onError);
        });
    }

    /**
     * 硬杀：Windows 先 `taskkill /F /T /PID`（收进程树），随后 `kill()` 兜底。
     *
     * @param child 子进程
     */
    private terminate(child: ChildProcess): void {
        if (child.exitCode !== null) {
            return;
        }
        if (process.platform === "win32" && child.pid) {
            try {
                const killer = spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
                    stdio: "ignore",
                    windowsHide: true,
                });
                killer.on("error", () => {
                    // taskkill 不可用（极少见）：交给下面的 kill()
                });
                killer.unref();
            } catch {
                // 继续走 kill()
            }
        }
        try {
            child.kill();
        } catch {
            // 已退出
        }
    }
}

/** 应用内单例（与 Folia Now Playing 服务同样的写法） */
const qqApiManager = new QqApiManager();

export default qqApiManager;