/**
 * `platform-account` 纯函数单测。
 *
 * 这层是纯数据变换，不 import `@shared/platform-auth/renderer`（主进程桥），
 * 所以在任何环境下都能跑；组件层的行为由 UI 验收覆盖。
 */
import { strict as assert } from "node:assert";
import test from "node:test";

import {
    MELO_BRAND_PLATFORM,
    PLATFORM_LOGIN_ORDER,
    findBrandAccount,
    formatQrExpiry,
    isAccountUsable,
    isMeloBrandSelection,
    pickAccountsForMenu,
    resolveAccountName,
    sortLoginablePlatforms,
} from "../platform-account";

/**
 * 造一个账号对象。
 *
 * @param platform 平台 key
 * @param status 登录态
 * @param nickname 昵称
 * @returns 账号
 */
function account(
    platform: OnlinePlatform,
    status: IAccount.IPlatformAccount["status"] = "loggedIn",
    nickname?: string,
): IAccount.IPlatformAccount {
    return { platform, status, nickname };
}

test("PLATFORM_LOGIN_ORDER：固定为 wy → tx → kg", () => {
    assert.deepEqual([...PLATFORM_LOGIN_ORDER], ["wy", "tx", "kg"]);
});

test("sortLoginablePlatforms：按固定顺序排，未知平台排最后", () => {
    const sorted = sortLoginablePlatforms([
        { platform: "kg", displayName: "酷狗", verified: false },
        { platform: "kw", displayName: "酷我", verified: false },
        { platform: "tx", displayName: "QQ音乐", verified: true },
        { platform: "wy", displayName: "网易云", verified: true },
    ]);

    assert.deepEqual(
        sorted.map((item) => item.platform),
        ["wy", "tx", "kg", "kw"],
    );
});

test("sortLoginablePlatforms：脏入参返回空数组而不是抛错", () => {
    assert.deepEqual(sortLoginablePlatforms(null), []);
    assert.deepEqual(sortLoginablePlatforms(undefined), []);
    // @ts-expect-error 故意传非数组，模拟 IPC 返回异常
    assert.deepEqual(sortLoginablePlatforms("wy"), []);
});

test("sortLoginablePlatforms：不修改入参", () => {
    const input = [
        { platform: "tx", displayName: "QQ音乐", verified: true },
        { platform: "wy", displayName: "网易云", verified: true },
    ] as const;
    const copy = [...input];

    sortLoginablePlatforms([...input]);

    assert.deepEqual(input, copy);
});

test("isAccountUsable：只有 loggedIn 算可用", () => {
    assert.equal(isAccountUsable(account("wy", "loggedIn")), true);
    assert.equal(isAccountUsable(account("wy", "expired")), false);
    assert.equal(isAccountUsable(account("wy", "guest")), false);
    assert.equal(isAccountUsable(undefined), false);
    assert.equal(isAccountUsable(null), false);
});

test("pickAccountsForMenu：过滤 guest、保留 expired、按固定顺序排", () => {
    const picked = pickAccountsForMenu([
        account("kg", "loggedIn", "狗子"),
        account("wy", "guest"),
        account("tx", "expired", "小Q"),
        account("wy", "loggedIn", "云村"),
    ]);

    assert.deepEqual(
        picked.map((item) => item.platform),
        ["wy", "tx", "kg"],
    );
});

test("pickAccountsForMenu：空 / 脏入参返回空数组", () => {
    assert.deepEqual(pickAccountsForMenu([]), []);
    assert.deepEqual(pickAccountsForMenu(null), []);
});

test("findBrandAccount：命中且 loggedIn 才返回账号", () => {
    const accounts = [account("wy", "loggedIn", "云村"), account("tx", "expired", "小Q")];

    assert.equal(findBrandAccount(accounts, "wy")?.nickname, "云村");
    // expired 不能当身份展示
    assert.equal(findBrandAccount(accounts, "tx"), undefined);
    // 空串 = 默认品牌
    assert.equal(findBrandAccount(accounts, ""), undefined);
    // 没登录过的平台
    assert.equal(findBrandAccount(accounts, "kg"), undefined);
});

test("findBrandAccount：脏入参不崩", () => {
    assert.equal(findBrandAccount(null, "wy"), undefined);
    assert.equal(findBrandAccount([], "wy"), undefined);
});

test("MELO_BRAND_PLATFORM：不可能和真实平台 key 撞上", () => {
    assert.equal(MELO_BRAND_PLATFORM, "__melo__");
    assert.equal(PLATFORM_LOGIN_ORDER.includes(MELO_BRAND_PLATFORM as never), false);
});

test("isMeloBrandSelection：空串 / __melo__ 都算 MeloDock，平台 key 不算", () => {
    assert.equal(isMeloBrandSelection(""), true);
    assert.equal(isMeloBrandSelection(MELO_BRAND_PLATFORM), true);
    // 老配置里可能压根没这个键，hook 会收敛成 undefined
    assert.equal(isMeloBrandSelection(undefined), true);
    assert.equal(isMeloBrandSelection(null), true);
    assert.equal(isMeloBrandSelection("wy"), false);
    assert.equal(isMeloBrandSelection("tx"), false);
});

test("findBrandAccount：__melo__ 不匹配任何真账号", () => {
    // 即使真有平台的 key 恰好长得像，也不会被当成账号
    const accounts = [account("wy", "loggedIn", "云村")];

    assert.equal(findBrandAccount(accounts, MELO_BRAND_PLATFORM), undefined);
});

test("resolveAccountName：昵称为空时退回「平台名 + 账号」", () => {
    assert.equal(resolveAccountName(account("wy", "loggedIn", "  云村  ")), "云村");
    assert.equal(resolveAccountName(account("wy", "loggedIn", "   ")), "网易云账号");
    assert.equal(resolveAccountName(account("wy", "loggedIn")), "网易云账号");
    assert.equal(resolveAccountName(undefined), "未命名账号");
});

test("formatQrExpiry：小于 1 分钟只显示秒", () => {
    assert.equal(formatQrExpiry(45_000), "45 秒");
    // 向上取整：0.4s 也还能扫一次
    assert.equal(formatQrExpiry(400), "1 秒");
});

test("formatQrExpiry：超过 1 分钟显示「分 + 补零秒」", () => {
    assert.equal(formatQrExpiry(133_000), "2 分 13 秒");
    assert.equal(formatQrExpiry(120_000), "2 分 00 秒");
});

test("formatQrExpiry：已过期 / 非法值返回空串", () => {
    assert.equal(formatQrExpiry(0), "");
    assert.equal(formatQrExpiry(-1000), "");
    assert.equal(formatQrExpiry(Number.NaN), "");
});
