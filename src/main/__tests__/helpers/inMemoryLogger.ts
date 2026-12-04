/**
 * @file main/__tests__/helpers/inMemoryLogger.ts
 * @description
 * 单测用的**内存 logger**：把 `@shared/logger/main` 换成收集到数组里的 stub。
 *
 * 与 `scripts/in-memory-test-logger.cjs`（跑 `npm test` 时的全局预加载）共用同一个
 * `globalThis` 键，所以「经 run-tests.mjs 跑」与「单跑某个 *.test.ts」都不会把假日志
 * 写进真机 main.log。生产代码不依赖本文件，只在测试里 import。
 */
import Module from "node:module";

/** 一条 logInfo 记录 */
export interface ICapturedInfo {
    message: string;
    extra?: unknown;
}

/** 一条 logError 记录 */
export interface ICapturedError {
    message: string;
    error?: unknown;
    extra?: unknown;
}

/** 内存里收集到的日志 */
export interface IInMemoryLoggerCapture {
    infos: ICapturedInfo[];
    errors: ICapturedError[];
    perfs: string[];
}

type GlobalWithCapture = typeof globalThis & {
    __MELODOCK_TEST_LOGGER__?: IInMemoryLoggerCapture;
};

const GLOBAL_KEY = "__MELODOCK_TEST_LOGGER__";

/** 造一份空的收集器 */
const createCapture = (): IInMemoryLoggerCapture => ({ infos: [], errors: [], perfs: [] });

/** 造一份把日志推进收集器的 stub */
const createStub = (capture: IInMemoryLoggerCapture): Record<string, unknown> => {
    const logInfo = (message: string, extra?: unknown): void => {
        capture.infos.push({ message: String(message), extra });
    };
    const logError = (message: string, error?: unknown, extra?: unknown): void => {
        capture.errors.push({ message: String(message), error, extra });
    };
    const logPerf = (message: string): void => {
        capture.perfs.push(String(message));
    };
    return {
        logInfo,
        logError,
        logPerf,
        logWarn: logInfo,
        logDebug: logInfo,
        logVerbose: logInfo,
    };
};

/**
 * 安装内存 logger（幂等）。
 *
 * 已经由预加载脚本装过就直接返回同一份收集器；否则自己 patch 一次 `Module._load`。
 *
 * @returns 当前进程共用的日志收集器
 */
export const installInMemoryLogger = (): IInMemoryLoggerCapture => {
    const host = globalThis as GlobalWithCapture;
    const existing = host.__MELODOCK_TEST_LOGGER__;
    if (existing) {
        return existing;
    }

    const capture = createCapture();
    const stub = createStub(capture);
    host.__MELODOCK_TEST_LOGGER__ = capture;

    const moduleHost = Module as unknown as {
        _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const original = moduleHost._load;
    moduleHost._load = function patched(request: string, parent: unknown, isMain: boolean): unknown {
        if (request === "@shared/logger/main" || request === "@/shared/logger/main") {
            return { __esModule: true, default: stub, ...stub };
        }
        return original.call(this, request, parent, isMain);
    };
    return capture;
};

/** 当前进程收集到的日志（首次 import 时即安装）。 */
export const testLogs: IInMemoryLoggerCapture = installInMemoryLogger();

/** 仅供需要显式调用的地方使用；键名与预加载脚本保持一致。 */
export const IN_MEMORY_LOGGER_KEY = GLOBAL_KEY;
