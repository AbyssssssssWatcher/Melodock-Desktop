/**
 * @file scripts/in-memory-test-logger.cjs
 * @description
 * 单测进程的预加载脚本：把 `@shared/logger/main` 换成**内存 stub**。
 *
 * 生产代码的 `getLogger()` 用 `require("@shared/logger/main")` 懒加载真实文件 logger，
 * 在 `npx tsx --test` 里这条 require 会解析到 `src/shared/logger/main.ts`，进而把
 * `logInfo/logError` 写进真机 `%APPDATA%/MeloDock/logs/main.log` —— 前几轮单测里的
 * 假数据（`Error renderer boom` / `provider refresh ...`）就是这么混进真机日志的。
 *
 * 这里在测试进程启动时一次性包住 `Module._load`：凡是请求该 logger 一律返回内存 stub，
 * 收集到数组里供断言用；其它模块照旧走原始加载。生产代码一行不改，真机日志一行不写。
 */
const Module = require("node:module");

const GLOBAL_KEY = "__MELODOCK_TEST_LOGGER__";

/**
 * 造一份内存收集器与它的 stub。
 * @returns {{ infos: Array, errors: Array, perfs: Array, stub: object }}
 */
function createCapture() {
    /** @type {Array<{message: string, extra?: unknown}>} */
    const infos = [];
    /** @type {Array<{message: string, error?: unknown, extra?: unknown}>} */
    const errors = [];
    /** @type {string[]} */
    const perfs = [];

    const logInfo = (message, extra) => {
        infos.push({ message: String(message), extra });
    };
    const logError = (message, error, extra) => {
        errors.push({ message: String(message), error, extra });
    };
    const logPerf = (message) => {
        perfs.push(String(message));
    };

    const stub = {
        logInfo,
        logError,
        logPerf,
        logWarn: logInfo,
        logDebug: logInfo,
        logVerbose: logInfo,
    };
    return { infos, errors, perfs, stub };
}

if (!globalThis[GLOBAL_KEY]) {
    const capture = createCapture();
    globalThis[GLOBAL_KEY] = capture;

    const original = Module._load;
    Module._load = function patched(request, parent, isMain) {
        if (request === "@shared/logger/main" || request === "@/shared/logger/main") {
            // 同时兼容 `require(...).default` 与直接取命名方法两种写法。
            return { __esModule: true, default: capture.stub, ...capture.stub };
        }
        return original.call(this, request, parent, isMain);
    };
}

module.exports = globalThis[GLOBAL_KEY];
