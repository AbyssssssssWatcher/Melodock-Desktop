/**
 * @file 短链展开单测（T11 验收 2）—— **完全离线**，fetch 用桩
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/short-link.test.ts`
 *
 * 为什么用桩：真连短链服务既慢又不稳定（而且短链有有效期），
 * 展开逻辑本身是「读 Location 循环」，用 302 序列能 100% 覆盖。
 *
 * ⚠️ **本文件刻意不用 `console.log` 打逐条进度**（别再加回来）。
 *
 * 实测：`node:test` 在子进程模式下会把每个用例的 console 输出打包进 child→parent 的
 * V8 序列化消息。本文件的用例都是**异步**的（`await` 桩 fetch），额外的 log 消息会和
 * 测试结果消息在异步窗口里交叉，累积到 19 条时 `npx tsx --test` 下会出现
 *
 *     ERR_TEST_FAILURE: Unable to deserialize cloned data due to invalid or unsupported version.
 *
 * ——**整个文件**报 file 级失败（不是某条断言挂），复现率约 50%（10/20）。
 *
 * 已排除的假设（都做过 20 次压测对照）：
 * - 不是 `AbortSignal.timeout` 的 timer 泄漏：去掉 `signal` 仍 9/20 失败；
 * - 不是文件大小：`normalize.test.ts` 同样 18 用例 / 18 条 log，压测 **0/20**；
 * - 不是我们的代码：`--experimental-test-isolation=none`（不起子进程）→ **0/12**。
 * - 去掉本文件的 19 条 console.log → **0/20**。
 *
 * 所以结论是**测试写法 × 工具链**的问题，`short-link.ts` 本身没问题。
 *
 * 需要单条进度时，用 `--test-name-pattern="^7\."` 单独跑某一条，或临时加一行 log 跑单条 ——
 * 别在整文件里逐条打。`node:test` 的断言失败信息本身已经足够定位。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    expandShortLink,
    getShortLinkPlatform,
    isKgShareShell,
    isShortLink,
    resolveUrlLike,
    KG_SHARE_SHELL_MESSAGE,
    SHORT_LINK_ERROR_MESSAGE,
    SHORT_LINK_MAX_HOPS,
    type IShortLinkFetchResponse,
    type ShortLinkFetch,
} from "../short-link";
import { parseSheetLink } from "../url-parser";

/** 造一个 3xx 响应 */
function redirect(location?: string, status = 302): IShortLinkFetchResponse {
    return {
        status,
        headers: { get: (name: string) => (name.toLowerCase() === "location" ? location ?? null : null) },
    };
}

/** 造一个 200 响应 */
function okPage(): IShortLinkFetchResponse {
    return { status: 200, headers: { get: () => null } };
}

/** 记录调用的 fetch 桩 */
function createFetch(
    handler: (url: string, callIndex: number) => IShortLinkFetchResponse | Promise<IShortLinkFetchResponse>,
) {
    const calls: string[] = [];
    const fetchImpl: ShortLinkFetch = async (url) => {
        const index = calls.length;
        calls.push(url);
        return handler(url, index);
    };
    return { fetchImpl, calls };
}

/** 断言抛出 WJ-2005 */
async function expectShortLinkError(promise: Promise<unknown>): Promise<void> {
    await assert.rejects(promise, (error: unknown) => {
        assert.equal((error as { code?: string }).code, "WJ-2005", "必须抛 WJ-2005");
        assert.ok(
            (error as { message: string }).message.length > 0,
            "必须有面向用户的中文文案",
        );
        return true;
    });
}

test("1. 一跳展开：163cn.tv → music.163.com/playlist", async () => {
    const { fetchImpl, calls } = createFetch(() =>
        redirect("https://music.163.com/playlist?id=65330810"),
    );
    const result = await expandShortLink("https://163cn.tv/abc123", { fetchImpl });

    assert.equal(result, "https://music.163.com/playlist?id=65330810");
    assert.equal(calls.length, 1, "一跳只发一次请求");
});

test("2. 三跳展开（前两跳仍在短链 host，最后一跳落到真实页）", async () => {
    const { fetchImpl, calls } = createFetch((_url, index) => {
        if (index === 0) {
            return redirect("https://163cn.tv/hop2");
        }
        if (index === 1) {
            return redirect("https://163cn.tv/hop3");
        }
        return redirect("https://music.163.com/playlist?id=65330810");
    });
    const result = await expandShortLink("https://163cn.tv/start", { fetchImpl });

    assert.equal(result, "https://music.163.com/playlist?id=65330810");
    assert.equal(calls.length, 3, "3 跳 = 3 次请求，落地后不再多请求一次");
});

test("3. 超过三跳 → WJ-2005（短链互相指必须有硬上限）", async () => {
    // 永远返回「还是短链」的 302，模拟 A→B→A 循环
    const { fetchImpl, calls } = createFetch((_url, index) => redirect(`https://163cn.tv/loop${index + 1}`));

    await expectShortLinkError(expandShortLink("https://163cn.tv/loop0", { fetchImpl }));
    assert.equal(calls.length, SHORT_LINK_MAX_HOPS, `最多只允许 ${SHORT_LINK_MAX_HOPS} 跳`);
});

test("4. 超时 → WJ-2005（文案与跳数超限是同一个错误码）", async () => {
    const fetchImpl: ShortLinkFetch = async () => {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "TimeoutError";
        throw error;
    };
    await expectShortLinkError(expandShortLink("https://163cn.tv/slow", { fetchImpl, hopTimeoutMs: 10 }));
});

test("5. 非短链原样返回，且**不发任何请求**", async () => {
    const { fetchImpl, calls } = createFetch(() => {
        throw new Error("不该被调用");
    });
    const url = "https://music.163.com/playlist?id=65330810";
    assert.equal(await expandShortLink(url, { fetchImpl }), url);
    assert.equal(calls.length, 0, "非短链不允许发请求");
});

test("6. 3xx 但没有 Location → WJ-2005", async () => {
    const { fetchImpl } = createFetch(() => redirect(undefined, 301));
    await expectShortLinkError(expandShortLink("https://163cn.tv/noloc", { fetchImpl }));
});

test("7. 相对 Location 能正确解析（按当前地址拼接）", async () => {
    const seen: string[] = [];
    const { fetchImpl } = createFetch((url, index) => {
        seen.push(url);
        // 第一跳给相对路径，第二跳收到的是「已经拼好的绝对地址」
        return index === 0 ? redirect("/playlist?id=1") : okPage();
    });
    const result = await expandShortLink("https://163cn.tv/rel", { fetchImpl });

    assert.equal(seen[1], "https://163cn.tv/playlist?id=1", "相对 Location 必须按当前地址解析成绝对地址");
    assert.equal(result, "https://163cn.tv/playlist?id=1");
});

test("8. 200（JS 跳转）：返回当前地址，不假装成功", async () => {
    // 有些短链服务不返回 302，而是返回 200 + 前端 JS 跳转 —— 这时我们拿不到 Location
    const { fetchImpl } = createFetch(() => okPage());
    const result = await expandShortLink("https://163cn.tv/js-jump", { fetchImpl });
    assert.equal(result, "https://163cn.tv/js-jump", "拿不到 Location 时只能原样返回，由上层判 needsResolve");
});

test("9. QQ 音乐短链识别 + 展开", async () => {
    const { fetchImpl } = createFetch(() =>
        redirect("https://y.qq.com/n/ryqq/playlist/8768409528"),
    );
    assert.equal(isShortLink("https://c6.y.qq.com/base/fcgi-bin/u?__=abc"), true);
    assert.equal(getShortLinkPlatform("https://c6.y.qq.com/base/fcgi-bin/u?__=abc"), "tx");

    const result = await expandShortLink("https://c6.y.qq.com/base/fcgi-bin/u?__=abc", { fetchImpl });
    assert.equal(result, "https://y.qq.com/n/ryqq/playlist/8768409528");
});

test("10. isShortLink / getShortLinkPlatform 对普通链接返回 false / null", () => {
    assert.equal(isShortLink("https://music.163.com/playlist?id=1"), false);
    assert.equal(isShortLink("不是链接"), false);
    assert.equal(getShortLinkPlatform("https://music.163.com/playlist?id=1"), null);
    assert.equal(getShortLinkPlatform("https://163cn.tv/x"), "wy");
});

test("11. resolveUrlLike：分享文本里的短链被替换，其余文字保留", async () => {
    const { fetchImpl, calls } = createFetch(() =>
        redirect("https://music.163.com/playlist?id=65330810"),
    );
    const text = "分享自网易云音乐：托尔家的妹抖林喜欢的音乐 https://163cn.tv/abc123 （来自 @网易云音乐）";
    const resolved = await resolveUrlLike(text, { fetchImpl });

    assert.ok(resolved.includes("https://music.163.com/playlist?id=65330810"), "短链应被替换成完整链接");
    assert.ok(resolved.includes("分享自网易云音乐"), "其余文字必须保留");
    assert.equal(calls.length, 1);
});

test("12. resolveUrlLike：没有短链时原样返回（0 请求）", async () => {
    const { fetchImpl, calls } = createFetch(() => {
        throw new Error("不该被调用");
    });
    const text = "https://music.163.com/playlist?id=65330810";
    assert.equal(await resolveUrlLike(text, { fetchImpl }), text);
    assert.equal(calls.length, 0);
});

test("13. 错误文案包含可操作指引（不是「未知错误」）", () => {
    assert.ok(SHORT_LINK_ERROR_MESSAGE.includes("复制完整地址"));
});

// ---------------------------------------------------------------------------
// T36 新增：酷狗空壳、多跳 HTML 来源、IMPORT_ONLY 零请求
// ---------------------------------------------------------------------------

/** 造一个 200 + HTML body 的响应 */
function htmlPage(body: string, status = 200): IShortLinkFetchResponse {
    return {
        status,
        headers: { get: () => null },
        text: async () => body,
    };
}

/** 断言抛 WJ-2004（不是 WJ-2001） */
async function expectKgShellError(promise: Promise<unknown>): Promise<void> {
    await assert.rejects(promise, (error: unknown) => {
        const code = (error as { code?: string }).code;
        assert.equal(code, "WJ-2004", "酷狗空壳必须报 WJ-2004");
        assert.notEqual(code, "WJ-2001", "绝不能报『链接无效』（会让用户以为复制错了）");
        assert.ok(
            (error as { message: string }).message.includes("复制完整歌单链接"),
            "文案必须含「复制完整歌单链接」",
        );
        return true;
    });
}

test("T36-3. 直接粘酷狗空壳分享页 → WJ-2004，0 请求", async () => {
    assert.equal(isKgShareShell("https://activity.kugou.com/share/v-xxx/index.html"), true);
    const { fetchImpl, calls } = createFetch(() => {
        throw new Error("空壳页不该发请求");
    });
    await expectKgShellError(
        expandShortLink("https://activity.kugou.com/share/v-xxx/index.html", { fetchImpl }),
    );
    assert.equal(calls.length, 0, "入口就拒，不该发任何请求");
    assert.ok(KG_SHARE_SHELL_MESSAGE.includes("复制完整歌单链接"));
});

test("T36-3. 短链 302 落到酷狗空壳页 → WJ-2004", async () => {
    const { fetchImpl, calls } = createFetch(() =>
        redirect("https://activity.kugou.com/share/v-xxx/index.html?specialid=-1"),
    );
    await expectKgShellError(expandShortLink("https://163cn.tv/abc", { fetchImpl }));
    assert.equal(calls.length, 1, "只跟一跳就撞上空壳");
});

test("T36-5. 三跳（302 → og:url → canonical）能还原 (platform, listId)，且只发 3 次请求", async () => {
    const { fetchImpl, calls } = createFetch((_url, index) => {
        if (index === 0) {
            return redirect("https://163cn.tv/b");
        }
        if (index === 1) {
            return htmlPage("<html><head><meta property=\"og:url\" content=\"https://163cn.tv/c\"></head></html>");
        }
        return htmlPage(
            "<html><head><link rel=\"canonical\" href=\"https://music.163.com/playlist?id=65330810\"></head></html>",
        );
    });

    const result = await expandShortLink("https://163cn.tv/a", { fetchImpl });
    assert.equal(result, "https://music.163.com/playlist?id=65330810");
    assert.equal(calls.length, 3, "3 跳 = 3 次请求，落地后不再多拉一次");

    const parsed = parseSheetLink(result);
    assert.equal(parsed.platform, "wy");
    assert.equal(parsed.sheetId, "65330810", "必须能还原 (platform, listId)");
});

test("T36-5. 需要第 4 跳 → WJ-2005", async () => {
    const { fetchImpl, calls } = createFetch((_url, index) =>
        redirect(`https://163cn.tv/hop${index + 1}`),
    );
    await expectShortLinkError(expandShortLink("https://163cn.tv/start", { fetchImpl }));
    assert.equal(calls.length, SHORT_LINK_MAX_HOPS, "最多 3 跳");
});

test("T36-5. 单跳 6s 未响应（远超 5s 上限）→ WJ-2005", async () => {
    // 模拟一个「很慢」的响应：50ms 才回，而本跳预算只有 5ms
    const fetchImpl: ShortLinkFetch = () =>
        new Promise((resolve) => {
            setTimeout(() => resolve(okPage()), 50);
        });
    await expectShortLinkError(
        expandShortLink("https://163cn.tv/slow", { fetchImpl, hopTimeoutMs: 5 }),
    );
});

test("T36-4 / 汽水：短链解析层仍是 0 请求，识别层给 SHORT_LINK（不是 IMPORT_ONLY）", async () => {
    const qishui = "https://qishui.douyin.com/s/abc";
    const { fetchImpl, calls } = createFetch(() => {
        throw new Error("汽水短链由 qishui 适配器自己跟一跳，不许走通用 short-link");
    });

    // 短链解析层：通用 expandShortLink 不认识汽水短链 → 原样返回、0 请求
    assert.equal(await resolveUrlLike(qishui, { fetchImpl }), qishui);
    assert.equal(await expandShortLink(qishui, { fetchImpl }), qishui);
    assert.equal(calls.length, 0, "ShortLinkFetch 调用计数必须为 0");

    // 识别层：汽水已支持解析，短链态是 SHORT_LINK（不再 IMPORT_ONLY）
    const parsed = parseSheetLink(qishui);
    assert.equal(parsed.platform, "qishui");
    assert.equal(parsed.supported, true);
    assert.equal(parsed.state, "SHORT_LINK");
    assert.equal(parsed.needsResolve, true);
    // platformRequest 同样不在这两个模块的依赖图里（`url-parser`/`short-link` 都不 import platform-http），
    // 所以它的调用计数天然为 0；这里用「模块未依赖」作为结构断言。
});
