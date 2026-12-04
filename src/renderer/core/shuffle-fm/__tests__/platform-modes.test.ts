/**
 * @file renderer/core/shuffle-fm/__tests__/platform-modes.test.ts
 * @description
 * 刷歌页「平台模式 / 场景」目录的离线单测（不碰 Electron / 真实网络）。
 *
 * 覆盖：
 * - 目录只列**真实支持**的平台能力（酷狗无场景 / 波点无模式）；
 * - QQ 目录映射只保留带 `poolId` 的条目（没 pool 取不到歌）；
 * - 选中判定（默认项 vs 具体模式 / 场景）；
 * - 目录加载的失败兜底（桥缺失 / 未登录 → 只剩默认 + 诚实提示）。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-fm/__tests__/platform-modes.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    isShuffleFmOptionSelected,
    loadShuffleFmCatalog,
    mapQqCatalog,
    readShuffleFmSelection,
    SHUFFLE_FM_DEFAULT_MODE_ID,
} from "../platform-modes";
import {
    markFmCatalogUnavailable,
    markFmSelectionUnavailable,
    resetFmSelectionAvailability,
} from "../mode-availability";

test("readShuffleFmSelection：空源 / 空字段一律 null", () => {
    assert.deepEqual(readShuffleFmSelection(null), { mode: null, scene: null });
    assert.deepEqual(readShuffleFmSelection({}), { mode: null, scene: null });
    assert.deepEqual(readShuffleFmSelection({ mode: "", scene: "" }), {
        mode: null,
        scene: null,
    });
    assert.deepEqual(readShuffleFmSelection({ mode: "small", scene: "1" }), {
        mode: "small",
        scene: "1",
    });
});

test("isShuffleFmOptionSelected：默认项只在「什么都没选」时命中", () => {
    const defaultOption = { id: SHUFFLE_FM_DEFAULT_MODE_ID, label: "默认" };
    assert.equal(
        isShuffleFmOptionSelected(defaultOption, { mode: null, scene: null }),
        true,
    );
    assert.equal(
        isShuffleFmOptionSelected(defaultOption, { mode: "small", scene: null }),
        false,
    );

    const option = { id: "x", label: "熟悉", mode: "FAMILIAR", scene: null as string | null };
    assert.equal(isShuffleFmOptionSelected(option, { mode: "FAMILIAR", scene: null }), true);
    assert.equal(isShuffleFmOptionSelected(option, { mode: "EXPLORE", scene: null }), false);
});

test("mapQqCatalog：只保留带 poolId 的条目，pool 写入 scene", () => {
    const mapped = mapQqCatalog({
        primaryModes: [
            { id: "1", name: "熟悉", poolId: "111" },
            { id: "2", name: "没有池" },
        ],
        scenes: [
            { id: "5", name: "通勤", poolId: "555" },
            { id: "6", name: "缺池" },
        ],
    });
    assert.deepEqual(
        mapped.modes.map((mode) => [mode.label, mode.mode, mode.scene]),
        [["熟悉", undefined, "111"]],
    );
    assert.deepEqual(
        mapped.scenes.map((scene) => [scene.label, scene.mode, scene.scene]),
        [["通勤", "guessYouLike", "555"]],
    );
});

test("mapQqCatalog：空 / 缺失目录 → 两个空数组（不造假条目）", () => {
    assert.deepEqual(mapQqCatalog(null), { modes: [], scenes: [] });
    assert.deepEqual(mapQqCatalog({}), { modes: [], scenes: [] });
});

test("酷狗：三个模式（发现 / 小众 / 30 秒），且不得再暴露任何场景 / 分类", async () => {
    const catalog = await loadShuffleFmCatalog("kg");
    assert.deepEqual(
        catalog.modes.map((mode) => [mode.label, mode.mode]),
        [
            ["发现", "normal"],
            ["小众", "small"],
            ["30 秒", "peak"],
        ],
    );
    /**
     * 真机（2026-12-01）：酷狗场景内容与分类名对不上（`3 运动专区` 返回苏联国歌、
     * `17 车载专区` 混入夜店慢摇）→ 按用户要求剔除全部场景与分类。
     * 这条是「不得回归」判据：一旦有人把场景加回来会立刻变红。
     */
    assert.deepEqual(catalog.scenes, [], "酷狗不得再返回任何场景 / 分类");
    assert.equal(catalog.sceneSource, undefined, "不应再有场景来源说明");
    assert.ok(catalog.notice && catalog.notice.includes("场景"), "要说明场景已移除");
});

test("酷狗：不得回归任何场景（SCENE 模式 / 数字场景 id 均不得出现）", async () => {
    const catalog = await loadShuffleFmCatalog("kg");
    for (const scene of catalog.scenes) {
        assert.notEqual(scene.mode, "SCENE", "不得回归 SCENE 场景模式");
        assert.doesNotMatch(scene.scene, /^\d+$/, "不得回归数字场景 id");
    }
    assert.equal(catalog.scenes.length, 0);
    // 三个真实私人 FM 模式仍在（不能把模式也删光）
    for (const mode of ["normal", "small", "peak"]) {
        assert.ok(
            catalog.modes.some((item) => item.mode === mode),
            `模式 ${mode} 不能丢`,
        );
    }
});

test("波点：没有模式 / 场景，明确注明「获取不到服务端分类」（不拿别家顶替）", async () => {
    const catalog = await loadShuffleFmCatalog("bodian");
    assert.deepEqual(catalog.modes, []);
    assert.deepEqual(catalog.scenes, []);
    assert.ok(catalog.notice);
    assert.ok(
        catalog.notice?.includes("获取不到服务端分类"),
        "UI 必须明确注明「获取不到服务端分类」，不得造假",
    );
});

test("网易云：仅保留默认电台（4 模式 + 42 场景实测与分类不符，已整组移除）", async () => {
    const catalog = await loadShuffleFmCatalog("wy");
    /**
     * 真网络实测（2026-12-01）：`SCENE_RCMD` 的 42 场景 / 4 模式虽然参数生效，
     * 但内容与分类语义完全不符（「日语」返回英文歌、「华语」返回越南语）。
     * 按用户要求整组移除，只保留无分类语义承诺的默认电台。
     */
    assert.deepEqual(
        catalog.modes.map((mode) => mode.mode ?? null),
        [null],
        "只保留默认",
    );
    assert.deepEqual(catalog.scenes, [], "42 个场景已移除");
    assert.equal(catalog.sceneSource, undefined);
    assert.ok(catalog.notice && catalog.notice.includes("分类"), "要说明实测不符已移除");
});

test("汽水：3 个模式 + 注入的场景目录映射（服务端下发）", async () => {
    const catalog = await loadShuffleFmCatalog("qishui", {
        loadQishuiScenes: async () => [
            { scene: "1001", name: "通勤路上", group: "场景" },
            { scene: "1002", name: "深夜", group: "" },
        ],
    });
    assert.deepEqual(
        catalog.modes.map((mode) => mode.mode ?? null),
        [null, "FAMILIAR", "EXPLORE"],
    );
    assert.deepEqual(
        catalog.scenes.map((scene) => [scene.scene, scene.label]),
        [
            ["1001", "通勤路上"],
            ["1002", "深夜"],
        ],
    );
    assert.ok(catalog.sceneSource);
});

test("QQ：有目录但服务端回 needLogin → 只留默认 + 中性说明（不写未登录）", async () => {
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => ({
            primaryModes: [{ id: "1", name: "熟悉", poolId: "111" }],
            scenes: [{ id: "5", name: "通勤", poolId: "555" }],
            needLogin: true,
        }),
    });
    /**
     * 真机（2026-12-01）报「QQ 无限播放模式全部读取失败」。
     * 即便服务端回 needLogin，用户可见层也只能说「暂不可用」——
     * MD 明明登录着的时候，needLogin 往往只是会话没注入好，写成「未登录」就是误报。
     */
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
        "只保留默认",
    );
    assert.deepEqual(catalog.scenes, []);
    assert.ok(catalog.notice && catalog.notice.includes("暂不可用"));
    assert.ok(!catalog.notice?.includes("未登录"), "不得误报未登录");
});

test("QQ：桥缺失 / 取不到目录 → 只留默认 + 中性说明", async () => {
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => null,
    });
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
        "取不到就只给默认（不伪造一个假的模式）",
    );
    assert.deepEqual(catalog.scenes, []);
    assert.ok(catalog.notice);
    assert.ok(!catalog.notice?.includes("未登录"));
});

test("QQ：目录读取抛错也不抛到上层", async () => {
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => {
            throw new Error("boom");
        },
    });
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
        "读不到目录时只留默认，不假装有模式",
    );
    assert.deepEqual(catalog.scenes, []);
    assert.ok(catalog.notice, "必须给一句说明");
    assert.ok(
        !catalog.notice?.includes("未登录"),
        "已登录时不能把它写成「未登录」（真机报障的核心）",
    );
});

test("QQ：桥缺失 → 隐藏模式分组 + 中性说明（不写「未登录」）", async () => {
    resetFmSelectionAvailability();
    // 单测环境没有 window 桥：readQqModesBridge 返回 undefined
    const catalog = await loadShuffleFmCatalog("tx");
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
        "缺桥时只给默认，不列假条目",
    );
    assert.deepEqual(catalog.scenes, []);
    assert.ok(catalog.notice);
    assert.ok(!catalog.notice?.includes("未登录"), "缺桥不等于未登录");
});

test("QQ：真未登录（服务端回 needLogin）也只给中性说明，不说未登录", async () => {
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => ({
            primaryModes: [],
            scenes: [],
            needLogin: true,
        }),
    });
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
    );
    assert.ok(catalog.notice && catalog.notice.includes("暂不可用"));
    assert.ok(!catalog.notice?.includes("未登录"), "不拿猜测冒充结论");
});

test("QQ：目录为空但没有 needLogin → 只留默认 + 中性说明", async () => {
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => ({ primaryModes: [], scenes: [] }),
    });
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
    );
    assert.ok(catalog.notice);
    assert.ok(!catalog.notice?.includes("未登录"));
});

test("QQ：目录有内容 → 默认 + 3 个服务端模式 + 场景（真实返回形状）", async () => {
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => ({
            primaryModes: [
                { id: "17", name: "探索模式", poolId: "1001" },
                { id: "18", name: "默认模式", poolId: "1000" },
                { id: "19", name: "熟悉模式", poolId: "1002" },
            ],
            scenes: [
                { id: "14", name: "助眠", poolId: "7121" },
                { id: "5", name: "专注", poolId: "7201" },
            ],
        }),
    });
    assert.deepEqual(
        catalog.modes.map((mode) => [mode.label, mode.scene ?? null]),
        [
            ["默认", null],
            ["探索模式", "1001"],
            ["默认模式", "1000"],
            ["熟悉模式", "1002"],
        ],
    );
    assert.deepEqual(
        catalog.scenes.map((scene) => [scene.label, scene.scene]),
        [
            ["助眠", "7121"],
            ["专注", "7201"],
        ],
    );
    assert.equal(catalog.notice, undefined, "一切正常时不该有多余提示");
});

test("QQ：取数层标记过的池要从菜单里消失（不展示兑现不了的档）", async () => {
    resetFmSelectionAvailability();
    // 场景项在菜单里带 `mode: "guessYouLike"`（见 mapQqCatalog），取数层的键与它一致
    markFmSelectionUnavailable("tx", "guessYouLike", "7121");
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => ({
            primaryModes: [{ id: "17", name: "探索模式", poolId: "1001" }],
            scenes: [
                { id: "14", name: "助眠", poolId: "7121" },
                { id: "5", name: "专注", poolId: "7201" },
            ],
        }),
    });
    assert.deepEqual(
        catalog.scenes.map((scene) => scene.label),
        ["专注"],
        "取不到歌的「助眠」必须隐藏",
    );
    assert.ok(catalog.modes.some((mode) => mode.scene === "1001"), "其它档不受影响");
    resetFmSelectionAvailability();
});

test("网易云：已移除的模式 / 场景不得回归（日语 / 国风等一律不出现）", async () => {
    resetFmSelectionAvailability();
    const catalog = await loadShuffleFmCatalog("wy");
    // 场景一律不得回归（42 个已整组移除）
    assert.deepEqual(catalog.scenes, [], "场景已整组移除，不得回归");
    // 旧的 4 个模式档位也不得回归
    const modes = catalog.modes.map((mode) => mode.mode ?? null);
    for (const removedMode of ["FAMILIAR", "EXPLORE", "PUZZLE_MODE_RCMD"]) {
        assert.equal(modes.includes(removedMode), false, `模式 ${removedMode} 不得回归`);
    }
    assert.ok(!catalog.notice?.includes("未登录"));
    resetFmSelectionAvailability();
});

test("网易云：模式全被标记 → 只留默认 + 中性说明（不写未登录）", async () => {
    resetFmSelectionAvailability();
    for (const mode of ["FAMILIAR", "EXPLORE", "PUZZLE_MODE_RCMD"]) {
        markFmSelectionUnavailable("wy", mode, null);
    }
    const catalog = await loadShuffleFmCatalog("wy");
    assert.deepEqual(
        catalog.modes.map((mode) => mode.mode ?? null),
        [null],
        "只剩默认",
    );
    assert.deepEqual(catalog.scenes, [], "模式都不行时场景一并收起");
    assert.ok(catalog.notice?.includes("默认电台"));
    assert.ok(!catalog.notice?.includes("未登录"));
    resetFmSelectionAvailability();
});

test("网易云：整组被判定不可用 → 只留默认（不再列出 4 模式 / 42 场景）", async () => {
    resetFmSelectionAvailability();
    markFmCatalogUnavailable("wy", "mode-empty");
    const catalog = await loadShuffleFmCatalog("wy");
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
        "整组隐藏后只保留默认",
    );
    assert.deepEqual(catalog.scenes, [], "场景整组收起");
    assert.ok(catalog.notice && catalog.notice.includes("暂不可用"));
    assert.ok(!catalog.notice?.includes("未登录"));
    resetFmSelectionAvailability();
});

test("QQ：整组被判定不可用 → 只留默认（即便目录能读到也不再列出）", async () => {
    resetFmSelectionAvailability();
    markFmCatalogUnavailable("tx", "pool-empty");
    const catalog = await loadShuffleFmCatalog("tx", {
        getGuessYouLikeModes: async () => ({
            primaryModes: [{ id: "17", name: "探索模式", poolId: "1001" }],
            scenes: [{ id: "14", name: "助眠", poolId: "7121" }],
        }),
    });
    assert.deepEqual(
        catalog.modes.map((mode) => mode.label),
        ["默认"],
        "整组隐藏优先于目录内容",
    );
    assert.deepEqual(catalog.scenes, []);
    assert.ok(catalog.notice?.includes("暂不可用"));
    resetFmSelectionAvailability();
});