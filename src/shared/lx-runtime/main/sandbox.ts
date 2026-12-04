/**
 * 落雪（lx-music）自定义音源脚本沙箱 —— 最小可用实现（T01 spike）。
 *
 * 设计约束（见 docs/ARCHITECTURE.md §3.2）：
 * 1. 必须使用 `node:vm`，不能用 `Function()`。脚本读 `globalThis.lx`，
 *    用 `Function()` 会污染真实全局对象，多脚本之间会互相串。
 * 2. `vm.runInContext(code, ctx, { timeout })` 的 timeout 只对**同步执行段**生效，
 *    能打断 `while(true){}` 这类死循环；异步挂起的回调不受保护，
 *    需要靠 timer 追踪 + dispose 清理。
 * 3. 注入白名单，绝不注入 require / module / exports / fs / net / child_process。
 *
 * 该文件不依赖 electron / axios，纯 node 环境可跑（便于 spike 与单测）。
 */
import vm from "node:vm";

/** 沙箱内最小日志接口。T07 应注入 `@shared/logger/main` 的实现。 */
export interface LxLogger {
    /** 普通信息 */
    info(message: string, extra?: unknown): void;
    /** 警告（脚本可恢复的问题） */
    warn(message: string, extra?: unknown): void;
    /** 错误（脚本抛错、初始化失败等） */
    error(message: string, error?: unknown): void;
    /** 调试（spike 用，正式实现可静默） */
    debug?(message: string, extra?: unknown): void;
}

/**
 * 基于 console 的 logger，带 `[lx:<scriptId 前 6 位>]` 前缀。
 * spike 阶段默认使用，T07 换成 electron-log。
 */
export function createConsoleLogger(scriptId: string): LxLogger {
    /* eslint-disable no-console -- 本函数的职责就是把脚本日志转发到 console */
    const tag = `[lx:${(scriptId || "unknown").slice(0, 6)}]`;
    const stringify = (extra: unknown): string => {
        if (extra === undefined || extra === null) {
            return "";
        }
        try {
            if (typeof extra === "string") {
                return extra;
            }
            return JSON.stringify(extra);
        } catch {
            return String(extra);
        }
    };
    return {
        info(message: string, extra?: unknown) {
            console.log(tag, message, stringify(extra));
        },
        warn(message: string, extra?: unknown) {
            console.warn(tag, message, stringify(extra));
        },
        error(message: string, error?: unknown) {
            const detail =
                error instanceof Error ? `${error.name}: ${error.message}\n${error.stack || ""}` : stringify(error);
            console.error(tag, message, detail);
        },
        debug(message: string, extra?: unknown) {
            if (process.env.LX_SPIKE_VERBOSE === "1") {
                console.log(tag, "[debug]", message, stringify(extra));
            }
        },
    };
}

/** 沙箱构造参数 */
export interface LxSandboxOptions {
    /** 脚本 id（用于日志前缀与 timer 归属） */
    scriptId: string;
    /**
   * 注入到沙箱全局的白名单对象。
   * 通常由 `LxApiFactory.create()` 产出的 `lx` 对象填充，其余（Buffer/URL/...）
   * 由沙箱自己补。调用方只需传 `{ lx }`。
   */
    globals?: Record<string, unknown>;
    /** 日志器，默认 console 前缀实现 */
    logger?: LxLogger;
    /** 同步段最大执行时间，默认 3000ms。0 表示不限制（不建议） */
    syncTimeoutMs?: number;
    /**
   * 是否注入 `process` 的只读快照。默认 true。
   * 注入的是**快照**，不是真实 process —— 脚本拿不到 `process.binding` / `process.exit`。
   */
    injectProcess?: boolean;
    /**
   * 额外注入的全局对象（spike 阶段用于验证其他脚本的兼容性）。
   * T07 不要开放这个口子。
   */
    extraGlobals?: Record<string, unknown>;
}

/** 计时器追踪记录 */
interface ITrackedTimer {
    kind: "timeout" | "interval";
    handle: ReturnType<typeof setTimeout>;
}

/**
 * 一个脚本对应一个沙箱实例。
 *
 * 生命周期：
 * ```ts
 * const sandbox = LxSandbox.createContext({ scriptId, globals: { lx } });
 * sandbox.runScript(code, "xxx.js");   // 同步段，超时抛 ERR_SCRIPT_EXECUTION_TIMEOUT
 * // ... 等待 inited、调用 action ...
 * sandbox.dispose();                   // 清 timer、断引用
 * ```
 */
export class LxSandbox {
    /** 脚本 id */
    public readonly scriptId: string;

    private readonly logger: LxLogger;
    private readonly syncTimeoutMs: number;
    private readonly context: vm.Context;
    private readonly timers: Map<number, ITrackedTimer> = new Map();
    private timerSeq = 0;
    private disposed = false;

    private constructor(options: LxSandboxOptions) {
        this.scriptId = options.scriptId;
        this.logger = options.logger || createConsoleLogger(options.scriptId);
        this.syncTimeoutMs = typeof options.syncTimeoutMs === "number" ? options.syncTimeoutMs : 3000;
        this.context = this.buildContext(options);
    }

    /**
   * 创建一个沙箱 context。
   *
   * @param options 沙箱参数
   * @returns 沙箱实例
   */
    public static createContext(options: LxSandboxOptions): LxSandbox {
        return new LxSandbox(options);
    }

    /**
   * 执行脚本源码。只执行一次（顶层 `const` 重复声明会抛错）。
   *
   * @param code 脚本源码
   * @param filename 用于错误栈的文件名，建议用脚本真实文件名
   * @throws 脚本自身的同步错误，或 vm 的 `ERR_SCRIPT_EXECUTION_TIMEOUT`
   */
    public runScript(code: string, filename = `${this.scriptId}.js`): void {
        this.assertUsable();
        vm.runInContext(code, this.context, {
            filename,
            // 仅对同步段生效；异步回调不在保护范围内
            timeout: this.syncTimeoutMs > 0 ? this.syncTimeoutMs : undefined,
            displayErrors: true,
        });
    }

    /**
   * 执行一段代码并返回其结果（spike 自检用，不给脚本用）。
   *
   * @param code 要执行的代码
   * @returns 代码的返回值
   */
    public evaluate<T = unknown>(code: string): T {
        this.assertUsable();
        return vm.runInContext(code, this.context, {
            timeout: this.syncTimeoutMs > 0 ? this.syncTimeoutMs : undefined,
        }) as T;
    }

    /** 当前存活的 timer 数量（验收「不内存泄漏」用） */
    public getPendingTimerCount(): number {
        return this.timers.size;
    }

    /**
   * 清理所有由脚本创建的 timer，释放 context 引用。
   * 幂等，可重复调用。
   */
    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        for (const tracked of this.timers.values()) {
            try {
                if (tracked.kind === "interval") {
                    clearInterval(tracked.handle);
                } else {
                    clearTimeout(tracked.handle);
                }
            } catch {
                /* 忽略清理异常 */
            }
        }
        this.timers.clear();
    }

    // ------------------------------------------------------------------
    // 内部实现
    // ------------------------------------------------------------------

    private assertUsable(): void {
        if (this.disposed) {
            throw new Error(`[lx-sandbox] 沙箱已释放，scriptId=${this.scriptId}`);
        }
    }

    /** 组装注入白名单 */
    private buildContext(options: LxSandboxOptions): vm.Context {
        const injected: Record<string, unknown> = {
            // 脚本主入口对象，由 LxApiFactory 产出
            lx: undefined,
            // console 转发，带前缀
            console: this.buildConsole(),
            // Buffer：注入**宿主** Buffer，保证 `Buffer.isBuffer()` 跨调用一致
            Buffer,
            // URL 相关
            URL,
            URLSearchParams,
            // 编解码
            TextDecoder,
            TextEncoder,
            // timer：注册并追踪，dispose 时统一清理
            setTimeout: this.buildSetTimeout(),
            setInterval: this.buildSetInterval(),
            clearTimeout: this.buildClearTimer(),
            clearInterval: this.buildClearTimer(),
            // 微任务（部分脚本会用 queueMicrotask）
            queueMicrotask,
            // 编码辅助：部分脚本直接用 btoa/atob
            btoa,
            atob,
        };

        if (options.injectProcess !== false) {
            // 只读快照：脚本常见的 `process.platform === "win32"` 判断能拿到值，
            // 但拿不到 process.binding / exit / env（避免提权）
            injected.process = Object.freeze({
                platform: process.platform,
                arch: process.arch,
                version: process.version,
                versions: Object.freeze({ node: process.versions.node }),
                env: Object.freeze({}),
                nextTick: (...args: unknown[]) => process.nextTick(...(args as [() => void])),
            });
        }

        if (options.extraGlobals) {
            for (const [key, value] of Object.entries(options.extraGlobals)) {
                injected[key] = value;
            }
        }

        if (options.globals) {
            for (const [key, value] of Object.entries(options.globals)) {
                injected[key] = value;
            }
        }

        // 先创建一个干净 context，再把白名单写进去。
        // 注意：不要直接 createContext(injected)，那样 injected 对象本身
        // 会和 context 产生双向绑定，宿主侧后续改动会"泄漏"进沙箱。
        const context = vm.createContext({}, {
            name: `lx-sandbox:${options.scriptId}`,
            codeGeneration: {
                // 禁止 eval / new Function，降低脚本逃逸风险
                strings: false,
                wasm: false,
            },
        });

        for (const [key, value] of Object.entries(injected)) {
            context[key] = value;
        }

        return context;
    }

    /** console 转发器 */
    private buildConsole(): Record<string, (...args: unknown[]) => void> {
        return {
            log: (...args: unknown[]) => this.logger.info("[script]", args.length > 1 ? args : args[0]),
            info: (...args: unknown[]) => this.logger.info("[script]", args.length > 1 ? args : args[0]),
            debug: (...args: unknown[]) => this.logger.debug?.("[script]", args.length > 1 ? args : args[0]),
            warn: (...args: unknown[]) => this.logger.warn("[script]", args.length > 1 ? args : args[0]),
            error: (...args: unknown[]) => this.logger.error("[script]", args.length > 1 ? args : args[0]),
        };
    }

    /** 注入给沙箱的 setTimeout：宿主 setTimeout + 追踪 */
    private buildSetTimeout(): (handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => number {
        return (handler, delay, ...args) => {
            if (this.disposed) {
                return -1;
            }
            const id = ++this.timerSeq;
            const handle = setTimeout(() => {
                this.timers.delete(id);
                try {
                    handler(...args);
                } catch (error) {
                    this.logger.error("timer 回调抛错", error);
                }
            }, delay ?? 0);
            this.timers.set(id, { kind: "timeout", handle });
            return id;
        };
    }

    /** 注入给沙箱的 setInterval */
    private buildSetInterval(): (handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => number {
        return (handler, delay, ...args) => {
            if (this.disposed) {
                return -1;
            }
            const id = ++this.timerSeq;
            const handle = setInterval(() => {
                try {
                    handler(...args);
                } catch (error) {
                    this.logger.error("interval 回调抛错", error);
                }
            }, delay ?? 0);
            this.timers.set(id, { kind: "interval", handle });
            return id;
        };
    }

    /** 注入给沙箱的 clearTimeout / clearInterval */
    private buildClearTimer(): (id?: number) => void {
        return (id) => {
            if (typeof id !== "number" || id <= 0) {
                return;
            }
            const tracked = this.timers.get(id);
            if (!tracked) {
                return;
            }
            this.timers.delete(id);
            if (tracked.kind === "interval") {
                clearInterval(tracked.handle);
            } else {
                clearTimeout(tracked.handle);
            }
        };
    }
}

/** `vm` 的同步超时错误码，spike 断言用 */
export const VM_TIMEOUT_CODE = "ERR_SCRIPT_EXECUTION_TIMEOUT";

/**
 * 判断一个错误是否来自 vm 同步执行超时。
 *
 * @param error 任意错误
 * @returns 是否超时
 */
export function isVmTimeoutError(error: unknown): boolean {
    return Boolean(
        error && typeof error === "object" && (error as { code?: string }).code === VM_TIMEOUT_CODE,
    );
}
