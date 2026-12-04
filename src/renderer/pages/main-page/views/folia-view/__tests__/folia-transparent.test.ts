/**
 * @file renderer/pages/main-page/views/folia-view/__tests__/folia-transparent.test.ts
 * @description
 * 「播放页透明背景」是 Folia 自己的开关，宿主必须回读同一份 localStorage 才能
 * 把皮肤底色 / 背景图一起让开。这一组用例钉住三件容易回归的事：
 *
 * 1. 键名与 Folia 的持久化键**逐字一致**（改一边不改另一边 = 开关永远读不到）；
 * 2. 只认字符串 `'true'`（与 Folia `getStoredBoolean` 同语义，`'1' / 'TRUE'` 都不算开）；
 * 3. 读不到时返回 `null` 而不是 `false` —— 调用方要保留上一次结论，
 *    否则页面导航的瞬间背景图会闪一下再消失。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    FOLIA_TRANSPARENT_ATTRIBUTE,
    FOLIA_TRANSPARENT_PROBE_SCRIPT,
    FOLIA_TRANSPARENT_STORAGE_KEY,
    applyFoliaTransparentAttribute,
    readFoliaTransparentState,
} from "../folia-transparent";

/**
 * 在 Node 里执行探针脚本。
 *
 * 把 `window` 作为函数参数传入即可隔离全局，不需要 jsdom：
 * 脚本只做 `window.localStorage.getItem(key) === "true"`。
 *
 * @param storage 伪造的 localStorage；`null` 模拟宿主没有 storage
 * @returns 探针的返回值（脚本约定一定是 boolean）
 */
function runProbe(storage: { getItem(key: string): string | null } | null): unknown {
    const evaluate = new Function("window", `return ${FOLIA_TRANSPARENT_PROBE_SCRIPT};`);
    return evaluate({ localStorage: storage });
}

describe("folia transparent background probe", () => {
    it("reads exactly the key Folia persists", () => {
        const seen: string[] = [];
        const result = runProbe({
            getItem: (key) => {
                seen.push(key);
                return "true";
            },
        });
        assert.equal(result, true);
        assert.deepEqual(seen, ["transparent_player_background"]);
        assert.equal(FOLIA_TRANSPARENT_STORAGE_KEY, "transparent_player_background");
    });

    it("only treats the string 'true' as enabled", () => {
        for (const stored of [null, "false", "1", "TRUE", "", " true"]) {
            assert.equal(runProbe({ getItem: () => stored }), false, `stored = ${JSON.stringify(stored)}`);
        }
        assert.equal(runProbe({ getItem: () => "true" }), true);
    });

    it("degrades to false when the guest storage is unavailable", () => {
        assert.equal(runProbe(null), false);
        assert.equal(
            runProbe({
                getItem: () => {
                    throw new Error("storage blocked");
                },
            }),
            false,
        );
    });
});

describe("readFoliaTransparentState", () => {
    it("returns null when there is no webview to ask", async () => {
        assert.equal(await readFoliaTransparentState(null), null);
        assert.equal(await readFoliaTransparentState(undefined), null);
        assert.equal(await readFoliaTransparentState({}), null);
    });

    it("probes the webview and maps the answer to true / false", async () => {
        const codes: string[] = [];
        const on = await readFoliaTransparentState({
            executeJavaScript: async (code) => {
                codes.push(code);
                return true;
            },
        });
        assert.equal(on, true);
        assert.equal(codes.length, 1);
        assert.ok(codes[0].includes(FOLIA_TRANSPARENT_STORAGE_KEY), "probe must read the same key");

        assert.equal(
            await readFoliaTransparentState({ executeJavaScript: async () => false }),
            false,
        );
        // 页面把「非 boolean」返回上来（旧页面 / 序列化差异）也按「关」处理
        assert.equal(
            await readFoliaTransparentState({ executeJavaScript: async () => "true" }),
            false,
        );
    });

    it("keeps an unknown state distinguishable from 'off'", async () => {
        assert.equal(
            await readFoliaTransparentState({
                executeJavaScript: async () => {
                    throw new Error("navigation in progress");
                },
            }),
            null,
        );
    });
});

/**
 * 宿主侧的整窗透明标记（`<html data-folia-transparent="1">`）。
 *
 * `app.scss` 的 `.app-container`（皮肤底色 + 背景图 + `::before`）与
 * `mode-view.scss` 的 `html / body / #root` 都以这个属性为唯一开关：
 * 打开时必须是 `"1"`，关闭 / 退出时必须**删除**，否则主页会一直透着桌面。
 */
describe("applyFoliaTransparentAttribute", () => {
    it("sets the marker to '1' when transparency is on", () => {
        const root = { dataset: {} as Record<string, string | undefined> };
        applyFoliaTransparentAttribute(root, true);
        assert.equal(root.dataset[FOLIA_TRANSPARENT_ATTRIBUTE], "1");
        assert.equal(FOLIA_TRANSPARENT_ATTRIBUTE, "foliaTransparent");
    });

    it("removes the marker instead of writing '0' when transparency is off", () => {
        const root = { dataset: { [FOLIA_TRANSPARENT_ATTRIBUTE]: "1" } as Record<
            string,
            string | undefined
        > };
        applyFoliaTransparentAttribute(root, false);
        assert.equal(FOLIA_TRANSPARENT_ATTRIBUTE in root.dataset, false);
        // 重复关闭是幂等的（退出模式时 cleanup 会再调一次）
        applyFoliaTransparentAttribute(root, false);
        assert.equal(FOLIA_TRANSPARENT_ATTRIBUTE in root.dataset, false);
    });
});