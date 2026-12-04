/**
 * @file 减少保护确认弹窗「关闭即结算」静态契约测试
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/shrink-confirm-close.test.ts`
 *
 * ## 为什么是静态契约
 * 仓库没有 jsdom / react-test-renderer（见 `platform-routing-view.test.ts` 的同类说明），
 * 无法在 Node 里真实挂载弹窗、模拟点 × 后卸载。这里读源码锁定导致 P1 的三处接线：
 * 1. `Reconfirm` 必须暴露 `onClose`，并在**组件卸载**时调用（覆盖 × / 遮罩 / Esc /
 *    任何 `hideModal()` / 换模板）；
 * 2. `askShrinkDecision` 必须把 `onClose` 接到 `finish(false)`（本地保留）；
 * 3. 必须有超时看门狗，保证即使卸载回调没触发也不会永久悬挂；
 * 4. 「按平台删除」要先 `finish(true)` 再关窗（否则卸载回调会先按本地保留结算）。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const SYNC_INDEX = "src/renderer/core/music-sheet/sync/index.ts";
const RECONFIRM = "src/renderer/components/Modal/templates/Reconfirm/index.tsx";

function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf8");
}

describe("Reconfirm：任何关闭路径都要回调 onClose", () => {
    const source = readSource(RECONFIRM);

    it("暴露 onClose 并从 props 解构", () => {
        assert.match(
            source,
            /onClose\?:\s*\(\)\s*=>\s*void/,
            "Reconfirm 必须声明 onClose?: () => void",
        );
        assert.match(
            source,
            /const\s*\{[^}]*onClose[^}]*\}\s*=\s*props/,
            "onClose 必须从 props 解构出来",
        );
    });

    it("组件卸载时调用最新 onClose（兜住 × / 遮罩 / Esc / hideModal / 换模板）", () => {
        assert.ok(
            source.includes("useEffect"),
            "卸载兜底必须用 useEffect 的 cleanup",
        );
        assert.ok(
            source.includes("onCloseRef.current?.()"),
            "cleanup 必须调用 onCloseRef.current?.()",
        );
        assert.ok(
            source.includes("onCloseRef.current = onClose"),
            "必须每次渲染更新 ref（避免 [] 依赖拿到旧闭包）",
        );
    });

    it("取消 / 确认按钮的原有语义没有被改坏", () => {
        assert.ok(source.includes("onCancel?.();"), "取消仍先走 onCancel");
        assert.ok(source.includes('data-type="dangerButton"'), "确认仍是危险按钮");
        assert.ok(source.includes("onClick={onConfirm}"), "确认仍绑 onConfirm");
    });
});

describe("askShrinkDecision：Promise 不允许悬挂（P1-2 回归）", () => {
    const source = readSource(SYNC_INDEX);
    /** 只截取 askShrinkDecision 函数体，避免误匹配同文件其它 setTimeout */
    const start = source.indexOf("function askShrinkDecision");
    const end = source.indexOf("/**\n * 标记「本次同步因减少保护而跳过", start);
    assert.ok(start >= 0 && end > start, "必须能找到 askShrinkDecision 函数体");
    const fn = source.slice(start, end);

    it("onClose 接到 finish(false)（关闭 = 本地保留）", () => {
        assert.match(
            fn,
            /onClose:\s*\(\)\s*=>\s*finish\(false\)/,
            "showModal 必须传 onClose: () => finish(false)",
        );
        assert.match(fn, /onCancel:\s*\(\)\s*=>\s*finish\(false\)/, "取消仍按本地保留");
    });

    it("有超时看门狗，且结算时清掉计时器", () => {
        assert.ok(
            fn.includes("SHRINK_DECISION_WATCHDOG_MS"),
            "必须有明确的看门狗常量",
        );
        assert.ok(fn.includes("setTimeout("), "必须启动看门狗计时器");
        assert.ok(fn.includes("clearTimeout(watchdog)"), "finish 必须清掉看门狗");
    });

    it("settled guard：只有第一次结算生效，且 resolve 前先置位", () => {
        const settledIdx = fn.indexOf("settled = true;");
        const resolveIdx = fn.indexOf("resolve(value);");
        assert.ok(settledIdx >= 0 && resolveIdx > settledIdx, "先置 settled 再 resolve");
        assert.ok(
            fn.includes("if (settled) {\n                return;\n            }"),
            "finish 必须对重复调用直接返回",
        );
    });

    it("确认删除先 finish(true) 再 hideModal（避免卸载回调抢先按本地保留）", () => {
        const confirmIdx = fn.indexOf("onConfirm:");
        assert.ok(confirmIdx >= 0, "必须有 onConfirm");
        const confirmBlock = fn.slice(confirmIdx, fn.indexOf("// 关键兜底", confirmIdx));
        const settleIdx = confirmBlock.indexOf("finish(true)");
        const hideIdx = confirmBlock.indexOf("hideModal()");
        assert.ok(settleIdx >= 0, "onConfirm 必须结算 true");
        assert.ok(hideIdx > settleIdx, "必须先 finish(true) 再 hideModal()");
    });

    it("动态 import 结算后再弹窗要短路（看门狗可能先触发）", () => {
        assert.match(
            fn,
            /\.then\(\(modal\)\s*=>\s*\{[\s\S]*if \(settled\) \{\s*return;\s*\}/,
            "import 完成后必须复核 settled，避免弹一个没人等待的窗",
        );
    });
});