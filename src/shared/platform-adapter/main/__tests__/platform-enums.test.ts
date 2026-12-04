/**
 * @file T41 · 平台枚举三表分离（类型 / 常量层）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/platform-enums.test.ts`
 *
 * 这张卡是**纯类型/常量**改造，所以本文件的重点是**编译期断言**：
 * - `SheetPlatform` 可赋给开放的 `PlatformKey`（能解析歌单 ⇒ 能当音源平台 key）
 * - `"kg"` **不能**赋给 `AccountPlatform`（`@ts-expect-error` 兜住，证明 D6 边界成立）
 *
 * 如果哪天有人把 `kg` 加进 `ACCOUNT_PLATFORMS`，`@ts-expect-error` 会变成
 * 「未使用的 expect-error」→ `tsc` 直接报错，这就是这张卡要的护栏。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    ACCOUNT_PLATFORMS,
    RESOLVABLE_PLATFORMS,
    ONLINE_PLATFORM_ORDER,
    isOnlinePlatform,
    onlinePlatformLabel,
    type AccountPlatform,
} from "@/common/constant";
import { getPlatformDisplayName } from "../url-parser";
import type { SheetPlatform } from "../types";

test("[T41-4] 类型断言：SheetPlatform 可赋给 PlatformKey；kg 不属于 AccountPlatform", () => {
    // 编译期：SheetPlatform 的成员必须都能当 PlatformKey（开放字符串）用
    const fromSheet: SheetPlatform = "kg";
    const asPlatformKey: PlatformKey = fromSheet;
    assert.equal(asPlatformKey, "kg");

    // 编译期：这一行**必须**报错（酷狗没有账号体系）——由 @ts-expect-error 兜住
    // @ts-expect-error kg 不是账号平台（ACCOUNT_PLATFORMS 严格 wy/tx，D6 硬边界）
    const notAccount: AccountPlatform = "kg";
    void notAccount;
});

test("[T41-1] 三张表常量：账号只 wy/tx，可解析六家（1.2.0 并入波点），UI 顺序不含 qishui", () => {
    assert.deepEqual([...ACCOUNT_PLATFORMS], ["wy", "tx"], "账号平台必须严格是 wy/tx");
    assert.deepEqual(
        [...RESOLVABLE_PLATFORMS],
        ["wy", "tx", "kg", "kw", "qishui", "bodian"],
        "可解析平台 = 六家（1.2.0 并入波点：适配器已注册，链接解析仍返回 WJ-2004）",
    );
    assert.deepEqual([...ONLINE_PLATFORM_ORDER], ["wy", "tx", "kg", "kw"], "qishui 不入账号/推荐侧的 UI 顺序");
});

test("[T41-1][W4] 咪咕 mg 是搜索型平台：属于 SheetPlatform，但不在 RESOLVABLE_PLATFORMS", () => {
    // 编译期：mg 必须能赋给 SheetPlatform（它有自己的适配器）
    const fromSheet: SheetPlatform = "mg";
    assert.equal(fromSheet, "mg");
    // 运行期：链接解析集合仍是六家，mg 不能进（它不做链接解析）
    assert.equal(
        (RESOLVABLE_PLATFORMS as readonly string[]).includes("mg"),
        false,
        "mg 只做搜索、不做链接解析，不许进 RESOLVABLE_PLATFORMS",
    );
    assert.equal(RESOLVABLE_PLATFORMS.length, 6, "RESOLVABLE_PLATFORMS 必须仍是六家");
    // 类型守卫：isOnlinePlatform 与 RESOLVABLE_PLATFORMS 同集合，mg 必须被判为 false
    assert.equal(isOnlinePlatform("wy"), true);
    assert.equal(isOnlinePlatform("bodian"), true);
    assert.equal(isOnlinePlatform("mg"), false, "mg 没有账号/链接解析能力，不是 OnlinePlatform");
});

test("[T41-1] 平台中文名覆盖全部 OnlinePlatform（含 qishui，避免回落到 key）", () => {
    for (const platform of ["wy", "tx", "qishui", "kg", "kw", "bodian"] as const) {
        assert.equal(typeof onlinePlatformLabel[platform], "string");
        assert.ok(onlinePlatformLabel[platform].length > 0, `${platform} 必须有中文名`);
    }
});

test("[T41-2] 穷尽 switch：getPlatformDisplayName 已补 kw 分支", () => {
    assert.equal(getPlatformDisplayName("wy"), "网易云音乐");
    assert.equal(getPlatformDisplayName("tx"), "QQ 音乐");
    assert.equal(getPlatformDisplayName("kg"), "酷狗音乐");
    assert.equal(getPlatformDisplayName("kw"), "酷我音乐", "kw 必须有自己的分支，不能落到 default");
    assert.equal(getPlatformDisplayName("qishui"), "汽水音乐");
    assert.equal(getPlatformDisplayName("unknown"), "未知平台");
});
