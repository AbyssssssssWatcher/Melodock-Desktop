/**
 * @file `lx-bridge` 单测用的 window 桩
 * @description
 * `@shared/lx-runtime/renderer` 在**模块加载时**就把桥抓下来了：
 * `const bridge = window["@shared/lx-runtime"]`。所以在 Node 里裸跑
 * `lx-bridge.ts` 之前，`globalThis.window` 必须已经就位。
 *
 * 为什么做成**独立模块**（而不是在测试文件里赋值）：
 * ESM 按 import 声明顺序求值 —— 子模块的整体求值发生在引用它的模块体执行之前，
 * 而模块体里的赋值语句要等 import 全部完成才跑。于是只要测试文件把
 * `import { stub } from "./helpers/lx-bridge-window-stub"` 写在
 * `import { hasUsableMusicSource } from "../lx-bridge"` **之前**，
 * 桩就一定先于 renderer.ts 执行，不需要 top-level await / 缓存击穿式的动态 import。
 *
 * 这个模块本身不是测试文件（`*.test.ts` 才被 `scripts/run-tests.mjs` 收集），
 * 只作为 `lx-bridge-usable-source.test.ts` 的前置。
 */

/** 桩的行为模式（覆盖 `hasUsableMusicSource` 的所有真实失败形态） */
export type TStubMode =
    /** 主进程正常回答：有源 */
    | "has-source"
    /** 主进程正常回答：一个可用源都没有 */
    | "no-source"
    /** IPC 同步抛错：通道没注册（主进程 `removeHandler` 过 / handler 没起） */
    | "throw"
    /** IPC 异步 reject：主进程还没初始化完 / 进程挂了 */
    | "reject"
    /** preload 版本旧，桥对象上没有这个方法（`bridge.x is not a function`） */
    | "missing-method"
    /** 通道存在但返回了非布尔（协议漂移） */
    | "non-boolean";

/** 桩状态：测试里改 `mode` 就能切换行为，不用重新 import 模块 */
export const stub: {
    mode: TStubMode;
    /** `hasUsableMusicSource` 被取用/调用的次数（用来断言「只问一次」） */
    calls: number;
    /**
     * 重置状态。
     *
     * @param mode 行为模式
     */
    reset: (mode: TStubMode) => void;
} = {
    mode: "has-source",
    calls: 0,
    reset(mode: TStubMode = "has-source"): void {
        stub.mode = mode;
        stub.calls = 0;
    },
};

(globalThis as { window?: unknown }).window = {
    "@shared/lx-runtime": {
        /**
         * 用 getter 而不是固定方法，是为了能模拟「preload 旧版本没有这个方法」：
         * 此时 `bridge.hasUsableMusicSource` 取到 `undefined`，调用时抛 TypeError，
         * 与真实环境完全一致（fail-open 必须也能兜住这种）。
         */
        get hasUsableMusicSource(): unknown {
            stub.calls += 1;
            const mode = stub.mode;
            if (mode === "missing-method") {
                return undefined;
            }
            return (): unknown => {
                if (mode === "throw") {
                    // electron 的真实抛错形态（code 被塞进 message）
                    throw new Error(
                        "Error invoking remote method '@shared/lx-runtime/has-usable-music-source': " +
                            "Error: No handler registered for '@shared/lx-runtime/has-usable-music-source'",
                    );
                }
                if (mode === "reject") {
                    return Promise.reject(new Error("主进程尚未初始化完成"));
                }
                if (mode === "non-boolean") {
                    return undefined;
                }
                return mode === "has-source";
            };
        },
    },
};
