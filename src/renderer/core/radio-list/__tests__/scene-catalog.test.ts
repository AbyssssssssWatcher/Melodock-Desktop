/**
 * @file renderer/core/radio-list/__tests__/scene-catalog.test.ts
 * @description
 * 汽水「场景电台」目录的纯逻辑单测。
 *
 * 运行：`npx tsx --test src/renderer/core/radio-list/__tests__/scene-catalog.test.ts`
 *
 * 守住三件事：
 * 1. 只认**真实场景卡**（`type:'radio'` + `personalFm.mode:'SCENE_RCMD'`），
 *    普通歌单 / 脏数据不占卡片位，数量与接口一致（不造假）；
 * 2. 分组来自接口的 `feed_mode_block[].title`（适配器放在 `description`），
 *    顺序与接口一致，无分组的场景放最后；
 * 3. 点击起播参数 = `SCENE_RCMD + scene`，`shuffle` / `fixed` 两条分支按设置项切换。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    SCENE_FIXED_QUEUE_LIMIT,
    SCENE_PLATFORM,
    SCENE_UNGROUPED_TITLE,
    extractSceneCards,
    groupScenes,
    resolveScenePlayback,
    sceneCatalogCountLabel,
    toSceneMediaItem,
} from "../scene-catalog";

/** 造一条适配器输出的场景摘要（= `mapSceneSheet` 的形状） */
function sceneItem(id: string, name: string, group?: string, artwork?: string) {
    return {
        platform: "qishui",
        id: `scene-${id}`,
        title: name,
        ...(group ? { description: group } : {}),
        ...(artwork ? { artwork } : {}),
        type: "radio",
        personalFm: { mode: "SCENE_RCMD", scene: id },
    };
}

test("[scene] 只还原真实场景卡：普通歌单 / 脏数据被丢弃，数量如实", () => {
    const cards = extractSceneCards([
        sceneItem("1001", "通勤路上", "场景", "https://p3-luna.douyinpic.com/img/"),
        sceneItem("1002", "睡前放松", "场景"),
        { platform: "qishui", id: "123", title: "普通歌单", type: "playlist" },
        // 同一场景重复出现（接口分块会重复）→ 只留第一张
        sceneItem("1001", "通勤路上（重复）", "场景"),
        // 脏数据：没有场景 id / 场景 id 非数字 / 没有名字
        { platform: "qishui", id: "scene-", title: "无 id", type: "radio", personalFm: { mode: "SCENE_RCMD", scene: "" } },
        { platform: "qishui", id: "scene-x", title: "非数字", type: "radio", personalFm: { mode: "SCENE_RCMD", scene: "abc" } },
        sceneItem("1003", ""),
        // 别的 FM 模式（不是场景，不该混进场景目录）
        { platform: "qishui", id: "scene-9", title: "熟悉频道", type: "radio", personalFm: { mode: "FAMILIAR", scene: "9" } },
    ]);

    assert.deepEqual(
        cards.map((card) => card.scene),
        ["1001", "1002"],
    );
    assert.equal(cards[0]?.name, "通勤路上");
    assert.equal(cards[0]?.group, "场景");
    assert.equal(cards[0]?.coverUrl, "https://p3-luna.douyinpic.com/img/");
    assert.equal(cards[0]?.itemId, "scene-1001");
    assert.equal(cards[1]?.coverUrl, undefined, "接口没给封面就不编");
    assert.equal(sceneCatalogCountLabel(cards.length), "共 2 个场景");
});

test("[scene] 车机接口给多少就展示多少（39 个场景 / 多个分组）", () => {
    const raw: unknown[] = [];
    for (let index = 0; index < 39; index += 1) {
        const group = index < 12 ? "场景" : index < 24 ? "心情" : index < 36 ? "风格" : "";
        raw.push(sceneItem(String(1000 + index), `场景${index + 1}`, group));
    }
    const cards = extractSceneCards(raw);
    assert.equal(cards.length, 39, "接口返回 39 个场景就展示 39 个");

    const groups = groupScenes(cards);
    assert.deepEqual(
        groups.map((group) => [group.title, group.scenes.length]),
        [
            ["场景", 12],
            ["心情", 12],
            ["风格", 12],
            [SCENE_UNGROUPED_TITLE, 3],
        ],
        "分组名与每组数量都来自接口；无分组的场景单独兜底成最后一组",
    );
    assert.equal(sceneCatalogCountLabel(cards.length), "共 39 个场景");
});

test("[scene] 卡片渲染数据：标题/副标题/封面/点击 id 都来自接口字段", () => {
    const [withCover, withoutCover] = extractSceneCards([
        sceneItem("1001", "通勤路上", "场景", "https://p3-luna.douyinpic.com/img/"),
        sceneItem("1002", "睡前放松", "场景"),
    ]);
    assert.ok(withCover && withoutCover);

    assert.deepEqual(toSceneMediaItem(withCover), {
        id: "scene-1001",
        platform: SCENE_PLATFORM,
        title: "通勤路上",
        description: "场景",
        artwork: "https://p3-luna.douyinpic.com/img/",
    });
    const plain = toSceneMediaItem(withoutCover);
    assert.equal(plain.title, "睡前放松");
    assert.equal(plain.description, "场景", "副标题（author 行）显示接口分组名");
    assert.equal("artwork" in plain, false, "接口没给封面就不带该字段（UI 走占位图）");
});

test("[scene] 空目录如实显示 0，不虚构分组", () => {
    assert.deepEqual(extractSceneCards([]), []);
    assert.deepEqual(extractSceneCards(null), []);
    assert.deepEqual(groupScenes([]), []);
    assert.equal(sceneCatalogCountLabel(0), "暂无场景");
});

test("[scene] 点击起播参数：默认 / shuffle 走刷歌，fixed 走固定队列", () => {
    const [card] = extractSceneCards([sceneItem("1001", "通勤路上", "场景")]);
    assert.ok(card, "场景卡必须能还原");

    const shuffle = resolveScenePlayback(card, undefined);
    assert.deepEqual(shuffle, {
        kind: "shuffle",
        platform: SCENE_PLATFORM,
        mode: "SCENE_RCMD",
        scene: "1001",
    });
    assert.equal(resolveScenePlayback(card, "shuffle").kind, "shuffle");
    assert.equal(resolveScenePlayback(card, "unknown-value").kind, "shuffle", "非法值按默认走刷歌");

    const fixed = resolveScenePlayback(card, "fixed");
    assert.deepEqual(fixed, {
        kind: "fixed",
        platform: SCENE_PLATFORM,
        mode: "SCENE_RCMD",
        scene: "1001",
        limit: SCENE_FIXED_QUEUE_LIMIT,
    });
    assert.equal(fixed.kind === "fixed" ? fixed.limit : 0, 30, "固定队列拉 30 首（与首页电台卡一致）");

    // 自定义条数：非法值回落默认，合法值向下取整
    const custom = resolveScenePlayback(card, "fixed", 12.9);
    assert.equal(custom.kind === "fixed" ? custom.limit : 0, 12);
    const fallback = resolveScenePlayback(card, "fixed", 0);
    assert.equal(fallback.kind === "fixed" ? fallback.limit : 0, SCENE_FIXED_QUEUE_LIMIT);
});