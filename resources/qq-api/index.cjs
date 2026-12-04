/**
 * @file resources/qq-api/index.cjs
 * @description
 * `@yakult-green-tea/qq-music-api` 的**子进程入口**（P0-1）。
 *
 * ## 为什么必须用这个 wrapper，而不是直接 require 包
 *
 * 这个包的 `main = dist/src/app.js`，**require 的副作用就是 `app.listen(port)`**：
 * 没有 `createApp()`，也没有任何「先构造、后启动」的入口。于是所有启动参数都只能
 * 靠环境变量，并且**必须在 require 之前**设好 —— `config` 在 require 时读取并冻结。
 *
 * 四个硬约束（spike 实测，见 `mf-desktop/tools/spike-qqapi/REPORT.md`）：
 *
 * 1. **端口**：只认 `process.env.PORT`（默认 3200）→ 宿主先探空闲端口，再用
 *    `MELO_QQ_API_PORT` 传进来，这里转写成 `PORT`。
 * 2. **Node 18 缺少 `globalThis.crypto`**：Electron 25 内置 Node 18，而包内
 *    `services/auth/androidDevice.js` 的 `randomInt` 直接调
 *    `globalThis.crypto.getRandomValues` → 不加垫片时 `/login/qr/create` 一定回
 *    502 `failureStage=mqtt-listener`（扫码登录 100% 失败）。所以先垫
 *    `node:crypto` 的 webcrypto，再 require 包。
 * 3. **`NODE_ENV=test` / `JEST_WORKER_ID`** 会让包进入 test 运行时：**不 listen**，
 *    导出的 `server` 为 `null`。子进程里必须清掉这两个变量。
 * 4. **`CI=1`** 阻止它自动打开 API Explorer（会弹浏览器）。
 *
 * ## 登录态持久化
 *
 * 包默认把凭证放内存（重启即丢）。宿主传 `MELO_QQ_AUTH_PATH` + `MELO_QQ_AUTH_SECRET`
 * 后转写成包认的 `QQ_AUTH_SESSION_PATH` / `QQ_SESSION_SECRET`（AES 加密落盘）。
 * 设备指纹仍按包的默认规则写 `<cwd>/.auth-state/qq-device.json`，所以宿主的 `cwd`
 * 必须是本目录（`resources/qq-api`）。
 *
 * ## 退出
 *
 * 包导出的 `server.close()` 之后进程**不会退出**（axios 的 keepAlive socket 还挂着），
 * 因此这里只用 `process.exit()`：IPC 收到 `{type:'stop'}` 或 SIGTERM 都直接退，
 * 兜底由宿主 `taskkill`。
 *
 * ## 通信协议（与 `src/main/qq-api/manager.ts` 逐字一致）
 *
 * | 方向 | 消息 |
 * | --- | --- |
 * | 子 → 宿主 | `{ type: 'ready', port }`（HTTP server 真正 listening 之后） |
 * | 子 → 宿主 | `{ type: 'error', message }`（启动失败，随后 exit 1） |
 * | 宿主 → 子 | `{ type: 'stop' }`（优雅退出） |
 */

/* 1) crypto 垫片必须在 require 任何包代码之前 —— 包的模块初始化阶段就可能用到它。 */
if (!globalThis.crypto) {
    globalThis.crypto = require("node:crypto").webcrypto;
}

/* 2) 启动参数：全部在 require 之前落到 process.env。 */
const port = String(process.env.MELO_QQ_API_PORT || "").trim();
if (port) {
    process.env.PORT = port;
}
// 阻止上游自动打开 API Explorer（会弹浏览器，子进程里没人关得掉）
process.env.CI = "1";
// 命中任一个都会让包进入 test 运行时 → 不 listen、server 为 null
delete process.env.NODE_ENV;
delete process.env.JEST_WORKER_ID;
if (process.env.MELO_QQ_AUTH_PATH) {
    process.env.QQ_AUTH_SESSION_PATH = process.env.MELO_QQ_AUTH_PATH;
}
if (process.env.MELO_QQ_AUTH_SECRET) {
    process.env.QQ_SESSION_SECRET = process.env.MELO_QQ_AUTH_SECRET;
}
/**
 * 设备指纹落盘位置。
 *
 * 包的默认值是 `<cwd>/.auth-state/qq-device.json`。宿主的 `cwd` 是只读资源目录
 * （打包后可能在 Program Files），写不进去就会**每次启动重新注册一台设备**；
 * 而且那个目录是随安装包分发的，真写进去等于把所有用户变成同一台设备。
 * 所以宿主显式传 `MELO_QQ_DEVICE_STATE_PATH`（userData 下的可写文件），这里转写。
 */
if (process.env.MELO_QQ_DEVICE_STATE_PATH) {
    process.env.QQ_AUTH_STATE_PATH = process.env.MELO_QQ_DEVICE_STATE_PATH;
}

/** 把启动期的致命错误报给宿主（没有 IPC 时退回 stderr）。 */
const reportFatal = (error) => {
    const message = String((error && error.stack) || error);
    process.stderr.write(`[qq-api] fatal: ${message}\n`);
    process.send?.({ type: "error", message });
    process.exit(1);
};

if (!port) {
    reportFatal(new Error("缺少 MELO_QQ_API_PORT：宿主必须先探测空闲端口再 spawn"));
}

let mod;
try {
    /**
     * 用包根做 require（`exports["."].require` → `dist/src/app.js`，与
     * `dist/src/app.js` 是同一个文件）。同步 require 比 dynamic import 少一层
     * ESM/CJS 互操作，且能保证「垫片一定先执行」。
     */
    mod = require("@yakult-green-tea/qq-music-api");
} catch (error) {
    reportFatal(error);
}

const server = mod?.server;
if (!server) {
    // 走到这里基本只有一个原因：环境里还有别的变量让包进了 test 运行时。
    reportFatal(new Error("require 之后未拿到 http.Server（包进入了 test 运行时？）"));
}

const readyPort = Number(process.env.PORT);

server.once("error", reportFatal);
server.once("listening", () => {
    // 宿主只认这条消息：它到了才说明端口真的绑上了（require 返回时只是开始 listen）。
    process.stderr.write(`[qq-api] listening on http://127.0.0.1:${readyPort}\n`);
    process.send?.({ type: "ready", port: readyPort });
});

/**
 * 上游是「一个长跑的服务」，单个请求的异步错误不应该带走整条链路：
 * 打到 stderr 供宿主的环形缓冲留档即可，真正的失效由宿主的 health() 发现并重启。
 */
process.on("unhandledRejection", (reason) => {
    process.stderr.write(`[qq-api] unhandledRejection: ${String((reason && reason.stack) || reason)}\n`);
});
process.on("uncaughtException", (error) => {
    process.stderr.write(`[qq-api] uncaughtException: ${String((error && error.stack) || error)}\n`);
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

// ---------------------------------------------------------------------------
// P4-a：宿主登录态注入（**唯一登录入口在 MeloDock**，这里只收票不扫码）
// ---------------------------------------------------------------------------

/**
 * 包内 auth 服务不是 `exports` 导出的子路径（package.json 的 exports 只有 `.` /
 * `./serverless` / `./mqtt`），所以按**文件绝对路径** require —— 绕过 exports 映射。
 *
 * 关键：`dist/src/app.js` 里的 controllers 也是 require 这同一个文件，
 * Node 的 require 缓存保证拿到的是**同一个 service 单例**，因此 `issue()` 出来的
 * token 能被 HTTP 路由 `resolveSession()` 认出来。
 */
const AUTH_SERVICE_FILE = require("node:path").join(
    __dirname,
    "node_modules",
    "@yakult-green-tea",
    "qq-music-api",
    "dist",
    "src",
    "services",
    "auth",
    "qrLogin.node.js",
);
const AUTH_EXPIRY_FILE = require("node:path").join(
    __dirname,
    "node_modules",
    "@yakult-green-tea",
    "qq-music-api",
    "dist",
    "src",
    "services",
    "auth",
    "authenticatedReads.js",
);

/** 最近一次由宿主注入的 token（重新注入前先撤掉旧的，避免会话越堆越多） */
let importedToken = "";

/** 取 auth 单例（拿不到就返回 null，由 handleImportSession 回错误） */
const authService = (() => {
    try {
        return require(AUTH_SERVICE_FILE).default;
    } catch (error) {
        process.stderr.write(`[qq-api] auth 服务不可用：${String((error && error.stack) || error)}\n`);
        return null;
    }
})();

/** 计算会话到期时间（musickey 自带寿命优先，缺字段回 24h） */
const resolveExpiry = (credential) => {
    try {
        const { authSessionExpiryAt } = require(AUTH_EXPIRY_FILE);
        const value = authSessionExpiryAt(credential, Date.now());
        if (Number.isFinite(value) && value > Date.now()) {
            return value;
        }
    } catch {
        // 退化到下面的兜底
    }
    return Date.now() + 12 * 60 * 60 * 1000;
};

/** 校验宿主传来的凭证形状（不打印任何值，只报缺哪个键） */
const credentialProblemOf = (credential) => {
    if (!credential || typeof credential !== "object") {
        return "缺少 credential";
    }
    const musicid = credential.musicid;
    const hasId =
        (typeof musicid === "string" && musicid.length > 0) ||
        (typeof musicid === "number" && Number.isFinite(musicid));
    if (!hasId) {
        return "缺少 musicid";
    }
    if (typeof credential.musickey !== "string" || !credential.musickey) {
        return "缺少 musickey";
    }
    if (typeof credential.loginType !== "number" || !Number.isFinite(credential.loginType)) {
        return "缺少 loginType";
    }
    return "";
};

/**
 * 把 MD 的 QQ 音乐登录票据注入成一条服务端会话。
 *
 * @param {{ credential: { musicid: string, musickey: string, loginType: number }, expiresAt?: number }} message
 */
const handleImportSession = async (message) => {
    const { credential } = message;
    const problem = credentialProblemOf(credential);
    if (problem) {
        process.send?.({ type: "session-import-failed", message: problem });
        return;
    }
    const service = authService;
    const resolver = service && service.sessionResolver;
    if (!resolver || typeof resolver.issue !== "function") {
        process.send?.({ type: "session-import-failed", message: "auth 服务未就绪（sessionResolver 不可用）" });
        return;
    }

    try {
        // 重新注入：先撤掉上一把，避免每次同步都往磁盘里多写一条
        if (importedToken) {
            await resolver.revoke(importedToken);
            importedToken = "";
        }
        const device = service.deviceStore.get();
        const expiresAt = Number(message.expiresAt) > Date.now() ? Number(message.expiresAt) : resolveExpiry(credential);
        const token = await resolver.issue({
            credential: {
                musicid: String(credential.musicid),
                musickey: credential.musickey,
                loginType: credential.loginType,
            },
            device,
            expiresAt,
        });
        importedToken = token;
        // 只报长度与是否有值，**永不打印 musickey**
        process.stderr.write(
            `[qq-api] session imported (hasKey=true, keyLength=${credential.musickey.length}, ` +
                `musicidLength=${String(credential.musicid).length}, loginType=${credential.loginType})\n`,
        );
        process.send?.({ type: "session-imported", token, expiresAt, hasKey: true });
    } catch (error) {
        process.send?.({
            type: "session-import-failed",
            message: String((error && error.message) || error),
        });
    }
};

/** 宿主登出：撤掉由宿主注入的那条会话（store.set/delete 会同步落盘，所以文件也随之清空） */
const handleClearSession = async () => {
    const service = authService;
    const resolver = service && service.sessionResolver;
    try {
        /**
         * 只撤「我们自己注入的」token。
         *
         * 这个子进程没有对用户开放扫码入口，仓库里不会冒出别的会话；如果将来加了，
         * 也应该由那条链路的持有者自己撤销，而不是这里一刀切 —— 直接清空文件还会和
         * 内存里的 store 打架（下次 persist 又把旧会话写回去）。
         */
        if (resolver && importedToken) {
            await resolver.revoke(importedToken);
        }
        importedToken = "";
        process.stderr.write("[qq-api] session cleared\n");
        process.send?.({ type: "session-cleared" });
    } catch (error) {
        process.send?.({ type: "session-cleared", warning: String((error && error.message) || error) });
    }
};

process.on("message", (message) => {
    if (!message || typeof message !== "object") {
        return;
    }
    if (message.type === "stop") {
        process.exit(0);
        return;
    }
    if (message.type === "import-session") {
        void handleImportSession(message);
        return;
    }
    if (message.type === "clear-session") {
        void handleClearSession();
    }
});

/** 宿主先死（崩溃 / 被强杀）时 IPC 会断开：此时也要跟着退，避免遗留孤儿进程。 */
process.on("disconnect", () => process.exit(0));