/**
 * @file __tests__/platform-like-settings.test.ts
 * @description
 * 「平台♥️歌曲管理」配置层（`platform-like-settings.ts`）的单测：**零 IO**（内存后端注入）。
 *
 * 守的六件事：
 * 1. 默认顺序 = `md / tx / wy / qishui / kg / bodian`，可拉取集合 = 写白名单；
 * 2. 归一：认识保序 / 去重 / 缺失补末尾；`enabled` 的「缺省=全部、空=空」语义；
 * 3. 持久化读写往返一致（localStorage 后端用内存桩替换）；
 * 4. 勾选 / 取消 / MD 不可勾选；拖拽移动顺序；
 * 5. `resolvePullPlatformOrder` 按用户顺序、剔除 `md`、补全；
 * 6. **与跨平台兜底顺序 `LIKE_FALLBACK_ORDER` 不相等、不互相引用**（防「改兜底顺序 → 合并顺序乱」）。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/platform-like-settings.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { LIKE_SYNC_PLATFORMS } from "../index";
import { LIKE_FALLBACK_ORDER } from "../fallback-order";
import * as settingsModule from "../platform-like-settings";
import {
    DEFAULT_PLATFORM_LIKE_SETTINGS,
    PLATFORM_LIKE_DEFAULT_ORDER,
    PLATFORM_LIKE_MD,
    PLATFORM_LIKE_PULLABLE_PLATFORMS,
    createPlatformLikeSettingsStore,
    isPullableLikePlatform,
    movePlatformInOrder,
    normalizePlatformLikeEnabled,
    normalizePlatformLikeOrder,
    normalizePlatformLikeSettings,
    resolvePlatformLikeSyncEnabled,
    resolvePullPlatformOrder,
    type IPlatformLikeSettingsBackend,
} from "../platform-like-settings";

/** 造一个内存持久化后端（模拟 localStorage） */
function createMemoryBackend(initial: string | null = null): IPlatformLikeSettingsBackend {
    let raw = initial;
    return {
        read: () => raw,
        write: (next) => {
            raw = next;
        },
    };
}

/* ------------------------------------------------------------------ */
/* 1. 默认值                                                            */
/* ------------------------------------------------------------------ */

test("[default] 默认顺序 = md/tx/wy/qishui/kg/bodian", () => {
    assert.deepEqual(
        [...PLATFORM_LIKE_DEFAULT_ORDER],
        ["md", "tx", "wy", "qishui", "kg", "bodian"],
    );
    assert.deepEqual([...DEFAULT_PLATFORM_LIKE_SETTINGS.order], [...PLATFORM_LIKE_DEFAULT_ORDER]);
    assert.deepEqual(
        [...DEFAULT_PLATFORM_LIKE_SETTINGS.enabled],
        [...PLATFORM_LIKE_PULLABLE_PLATFORMS],
    );
});

test("[default] 可拉取平台集合与写白名单 LIKE_SYNC_PLATFORMS 完全一致", () => {
    assert.deepEqual(
        [...PLATFORM_LIKE_PULLABLE_PLATFORMS].sort(),
        [...LIKE_SYNC_PLATFORMS].sort(),
        "弹窗能勾选的平台必须刚好等于能写「我喜欢」的白名单",
    );
    assert.equal(isPullableLikePlatform("md"), false, "md 不是可拉取平台");
    assert.equal(isPullableLikePlatform("wy"), true);
});

/* ------------------------------------------------------------------ */
/* 2. 归一                                                              */
/* ------------------------------------------------------------------ */

test("[normalize] order：认识保序、去重、缺失按默认补到末尾", () => {
    assert.deepEqual(
        normalizePlatformLikeOrder(["kg", "wy", "kg", "bogus"]),
        ["kg", "wy", "md", "tx", "qishui", "bodian"],
    );
    assert.deepEqual(normalizePlatformLikeOrder(null), [...PLATFORM_LIKE_DEFAULT_ORDER]);
});

test("[normalize] enabled：缺省→全部；空数组→空；脏值过滤并按固定顺序输出", () => {
    assert.deepEqual((normalizePlatformLikeEnabled(undefined) as string[]).sort(), [
        ...PLATFORM_LIKE_PULLABLE_PLATFORMS,
    ].sort());
    assert.deepEqual(normalizePlatformLikeEnabled([]), []);
    assert.deepEqual(normalizePlatformLikeEnabled(["KG", "wy", "md", "bogus", "wy"]), ["wy", "kg"]);
});

test("[normalize] 整份配置：脏结构也能得到可直接使用的值", () => {
    const settings = normalizePlatformLikeSettings({ order: ["tx"], enabled: "nope" });
    assert.deepEqual(settings.order, ["tx", "md", "wy", "qishui", "kg", "bodian"]);
    // enabled 非数组 → 默认全部
    assert.deepEqual([...settings.enabled].sort(), [...PLATFORM_LIKE_PULLABLE_PLATFORMS].sort());
    // 完全脏的输入 → 默认值
    assert.deepEqual(normalizePlatformLikeSettings(null), {
        order: [...PLATFORM_LIKE_DEFAULT_ORDER],
        enabled: [...PLATFORM_LIKE_PULLABLE_PLATFORMS],
    });
});

/* ------------------------------------------------------------------ */
/* 3. 持久化往返                                                         */
/* ------------------------------------------------------------------ */

test("[store] 持久化读写往返一致", () => {
    const backend = createMemoryBackend();
    const store = createPlatformLikeSettingsStore(backend);

    store.setOrder(["kg", "wy", "tx", "qishui", "bodian", "md"]);
    store.setEnabled(["kg", "wy"]);

    // 用同一个后端重新造一个 store（模拟「重启后再读」）
    const reopened = createPlatformLikeSettingsStore(backend).get();
    assert.deepEqual(reopened.order, ["kg", "wy", "tx", "qishui", "bodian", "md"]);
    assert.deepEqual(reopened.enabled, ["wy", "kg"], "enabled 按固定顺序输出（wy 在 kg 前）");
});

test("[store] 损坏的原始串回默认值（不把坏数据继续传下去）", () => {
    const store = createPlatformLikeSettingsStore(createMemoryBackend("{ not json"));
    assert.deepEqual(store.get().order, [...PLATFORM_LIKE_DEFAULT_ORDER]);
});

/* ------------------------------------------------------------------ */
/* 4. 勾选 / 拖拽                                                       */
/* ------------------------------------------------------------------ */

test("[store] toggle：勾选 / 取消可拉取平台；md 不可勾选", () => {
    const store = createPlatformLikeSettingsStore(createMemoryBackend());
    // 默认全选 → 取消 wy
    let current = store.toggle("wy");
    assert.equal(current.enabled.includes("wy"), false);
    // 再勾回来
    current = store.toggle("wy");
    assert.equal(current.enabled.includes("wy"), true);
    // md 忽略
    const before = current.enabled.slice();
    current = store.toggle(PLATFORM_LIKE_MD);
    assert.deepEqual(current.enabled, before, "md 是目标，不可勾选");
});

test("[order] movePlatformInOrder：上下移动、越界安全", () => {
    assert.deepEqual(
        movePlatformInOrder([...PLATFORM_LIKE_DEFAULT_ORDER], 0, 2),
        ["tx", "wy", "md", "qishui", "kg", "bodian"],
    );
    assert.deepEqual(
        movePlatformInOrder([...PLATFORM_LIKE_DEFAULT_ORDER], 5, 0),
        ["bodian", "md", "tx", "wy", "qishui", "kg"],
    );
    // 越界 / 非法 → 原顺序（归一后）
    assert.deepEqual(
        movePlatformInOrder([...PLATFORM_LIKE_DEFAULT_ORDER], -1, 99),
        [...PLATFORM_LIKE_DEFAULT_ORDER],
    );
});

/* ------------------------------------------------------------------ */
/* 5. resolvePullPlatformOrder                                          */
/* ------------------------------------------------------------------ */

test("[order] resolvePullPlatformOrder 按用户顺序、剔除 md、补全缺失", () => {
    assert.deepEqual(resolvePullPlatformOrder(["md", "kg", "wy", "qishui", "tx", "bodian"]), [
        "kg",
        "wy",
        "qishui",
        "tx",
        "bodian",
    ]);
    // 只给两个也补全成五个（固定顺序补在末尾）
    assert.deepEqual(resolvePullPlatformOrder(["kg", "wy"]), [
        "kg",
        "wy",
        "tx",
        "qishui",
        "bodian",
    ]);
});

/* ------------------------------------------------------------------ */
/* 6. 与兜底顺序不相等 / 不互相引用                                      */
/* ------------------------------------------------------------------ */

test("[guard] 与 LIKE_FALLBACK_ORDER 不相等、且本模块不导出/不引用它", () => {
    assert.notDeepEqual(
        [...PLATFORM_LIKE_DEFAULT_ORDER],
        [...LIKE_FALLBACK_ORDER],
        "弹窗默认顺序（md 打头）不能与兜底顺序（tx 打头）相同",
    );
    assert.deepEqual(resolvePullPlatformOrder(PLATFORM_LIKE_DEFAULT_ORDER).slice(0, 2), [
        "tx",
        "wy",
    ], "弹窗默认拉取顺序 tx 打头（注意 md 被剔除）");
    assert.equal(
        (PLATFORM_LIKE_DEFAULT_ORDER as readonly string[])[0],
        "md",
        "弹窗顺序首元素是 md",
    );
    assert.equal((LIKE_FALLBACK_ORDER as readonly string[])[0], "tx", "兜底顺序首元素是 tx");
    // 结构证据：本模块绝不 re-export 兜底常量
    assert.equal(
        Object.prototype.hasOwnProperty.call(settingsModule, "LIKE_FALLBACK_ORDER"),
        false,
        "平台♥️管理配置不得引用/导出兜底顺序常量",
    );
});

/* ------------------------------------------------------------------ */
/* 7. 同步开关归一                                                       */
/* ------------------------------------------------------------------ */

test("[sync] 只有显式 false 才算关闭，其它值都算开启", () => {
    assert.equal(resolvePlatformLikeSyncEnabled(false), false);
    assert.equal(resolvePlatformLikeSyncEnabled(true), true);
    assert.equal(resolvePlatformLikeSyncEnabled(undefined), true);
    assert.equal(resolvePlatformLikeSyncEnabled(null), true);
    assert.equal(resolvePlatformLikeSyncEnabled("nope"), true);
});
