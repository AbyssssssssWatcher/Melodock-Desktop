/**
 * @file renderer/core/folia/__tests__/stage-params.test.ts
 * @description
 * `?melo=` 是 Folia 侧「宿主模式」的唯一开关。
 *
 * 回归背景：`pageSource === "remote"` 的分支曾经是唯一不带 `melo` 的一条 —— 用户把
 * 「页面来源」切到在线之后，宿主守卫（「等待外部输入」卡片、登录入口、状态提示）
 * 整套静默失效，观感就是「明明修过又出现了」。这一组用例逐个分支钉住它。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    appendFoliaParams,
    buildFoliaStageParams,
    type FoliaSurface,
    type IFoliaStageParamsInput,
} from "../use-folia-stage";

const base: IFoliaStageParamsInput = {
    surface: "player",
    pageSource: "builtin",
    port: 9863,
    visualizer: "classic",
    background: "latent",
    subtitleBottomPx: 112,
    transparent: false,
    daylight: false,
};

const SURFACES: FoliaSurface[] = ["stage", "settings", "library", "player"];
const SOURCES: Array<IFoliaStageParamsInput["pageSource"]> = ["builtin", "remote"];

describe("folia stage params", () => {
    it("always carries melo, for every surface and page source", () => {
        for (const surface of SURFACES) {
            for (const pageSource of SOURCES) {
                const params = buildFoliaStageParams({ ...base, surface, pageSource });
                assert.equal(params.melo, surface, `${surface} / ${pageSource}`);
            }
        }
    });

    it("keeps the surface the URL needs for the built-in pages", () => {
        assert.deepEqual(buildFoliaStageParams({ ...base, surface: "settings" }), { melo: "settings" });
        assert.deepEqual(buildFoliaStageParams({ ...base, surface: "library" }), { melo: "library" });
        assert.deepEqual(buildFoliaStageParams({ ...base, surface: "player" }), {
            melo: "player",
            lang: "zh-CN",
        });
    });

    it("still builds the obs stage params for the stage surface", () => {
        const params = buildFoliaStageParams({ ...base, surface: "stage" });
        assert.equal(params.melo, "stage");
        assert.equal(params.obs, "1");
        assert.equal(params.obsSource, "now-playing");
        assert.equal(params.host, "127.0.0.1:9863");
        assert.equal(params.obsLocal, "1");
        assert.equal(params.subtitleBottom, "112");
        assert.equal(params.subtitleBg, "0");
    });

    it("keeps the remote page's appearance params and adds melo", () => {
        const params = buildFoliaStageParams({
            ...base,
            pageSource: "remote",
            surface: "player",
            visualizer: "sora",
            background: "nomand",
            transparent: true,
            daylight: true,
        });
        assert.equal(params.melo, "player");
        assert.equal(params.obs, "1");
        assert.equal(params.obsSource, "now-playing");
        assert.equal(params.host, "127.0.0.1:9863");
        assert.equal(params.visualizer, "sora");
        assert.equal(params.bg, "nomand");
        assert.equal(params.subtitleBottom, "112");
        assert.equal(params.subtitleBg, "0");
        assert.equal(params.themeMode, "builtin");
        assert.equal(params.transparent, "1");
        assert.equal(params.daylight, "1");
        assert.equal(params.lang, "zh-CN");
    });

    it("lands melo in the final URL", () => {
        const params = buildFoliaStageParams({ ...base, surface: "player" });
        const url = new URL(appendFoliaParams("http://127.0.0.1:9863/index.html", params));
        assert.equal(url.searchParams.get("melo"), "player");
    });
});