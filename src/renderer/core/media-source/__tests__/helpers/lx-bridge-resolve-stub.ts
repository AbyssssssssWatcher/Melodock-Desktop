/**
 * @file `lx-bridge.resolveMusicUrl` 单测用的 window 桩
 * @description
 * `@shared/lx-runtime/renderer` 在**模块加载时**就把桥抓下来了
 * （`const bridge = window["@shared/lx-runtime"]`），所以要在 Node 里裸跑
 * `lx-bridge.ts` 前先把 `globalThis.window` 就位。
 *
 * 与 `lx-bridge-window-stub.ts` 同为「必须先于 `../lx-bridge` 求值」的桩模块
 * （ESM 按 import 声明顺序求值），区别只在这里记录 **resolveMusicUrl 的入参**，
 * 用来断言 T7 的 `purpose` 透传契约。
 *
 * 这个文件不是 `*.test.ts`，不会被 `scripts/run-tests.mjs` 收集，只作前置。
 */

/** 被捕获的最近一次取址请求（形状同 `ILxResolveRequestLike`） */
export const resolveStub: {
    calls: number;
    lastRequest: Record<string, unknown> | undefined;
    reset: () => void;
} = {
    calls: 0,
    lastRequest: undefined,
    reset(): void {
        resolveStub.calls = 0;
        resolveStub.lastRequest = undefined;
    },
};

(globalThis as { window?: unknown }).window = {
    "@shared/lx-runtime": {
        resolveMusicUrl: async (request: Record<string, unknown>): Promise<unknown> => {
            resolveStub.calls += 1;
            resolveStub.lastRequest = request;
            return { ok: true, url: "https://cdn.example/a.mp3", attempts: [] };
        },
    },
};
