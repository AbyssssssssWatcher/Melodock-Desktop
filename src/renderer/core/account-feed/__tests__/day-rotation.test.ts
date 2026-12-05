/**
 * @file renderer/core/account-feed/__tests__/day-rotation.test.ts
 * @description
 * `featured` 的**每日轮换**口径单测（2026-12-05，用户拍板「账号个性化 + 每日轮换两者都要」）：
 * - `kg`：`dayIndex` 驱动歌单广场页码（同日同页、跨天换页、不传与改造前一致、满页数绕回）；
 * - `tx`：`dayIndex` 叠加到本地轮转窗口起点（手动 `rotateRound` 仍在其上叠加）；
 * - `qishui` / `bodian`：对固定列表按天确定性打乱（同日同序、跨天变）；
 * - `wy`：**不参与日轮换**（保留天然个性化，页码/顺序都不动）。
 *
 * 注入依赖，不碰 Electron / 真网络。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { loadAccountFeed, type IAccountFeedDeps } from "../index";
import type { AccountFeedKind, IAccountFeedPage } from "@shared/platform-adapter/main/types";

/** 造一页歌单 */
function sheetPage(ids: readonly string[], platform: string): IAccountFeedPage {
    return {
        available: true,
        needLogin: false,
        itemType: "sheet",
        items: ids.map((id) => ({ platform: platform as never, id, title: id })),
        hasMore: false,
    };
}

/** 取结果里的 id 序列 */
function ids(items: readonly unknown[]): string[] {
    return items.map((item) => String((item as { id?: string }).id ?? ""));
}

/** 一个只登录某平台、适配器行为可定制的依赖 */
function singlePlatformDeps(
    platform: string,
    adapter: (page: number | undefined) => IAccountFeedPage,
    qqPool?: Array<{ id: string; name: string }>,
): { deps: IAccountFeedDeps; adapterPages: number[] } {
    const adapterPages: number[] = [];
    const deps: IAccountFeedDeps = {
        getAccounts: async () => [{ platform, status: "loggedIn" }],
        getAdapterFeed: async (_platform, _kind, _limit, page) => {
            adapterPages.push(page ?? 1);
            return adapter(page);
        },
        getQqPage: async (kind: AccountFeedKind, limit: number) => {
            if (kind !== "featured" || !qqPool) {
                return { items: [], hasMore: false, nextOffset: 0 };
            }
            return { items: qqPool.slice(0, limit), hasMore: false, nextOffset: limit };
        },
    };
    return { deps, adapterPages };
}

test("kg featured：dayIndex 驱动歌单广场页码（同日同页 / 跨天换页 / 不传=第1页 / 绕回）", async () => {
    // 适配器按传入 page 返回不同的歌单 id，便于验证「页码真的变了」
    const { deps, adapterPages } = singlePlatformDeps("kg", (page) =>
        sheetPage([`kg-${page}-a`, `kg-${page}-b`], "kg"),
    );

    // 1) 不传 dayIndex：与改造前一致，始终第 1 页
    const base = await loadAccountFeed({ platform: "kg", kind: "featured", limit: 20 }, deps);
    assert.deepEqual(adapterPages, [1], "不传 dayIndex 时 kg 仍固定第 1 页");

    // 2) 同一天两次：页码一致、内容一致
    adapterPages.length = 0;
    const day0a = await loadAccountFeed({ platform: "kg", kind: "featured", limit: 20, dayIndex: 0 }, deps);
    const day0b = await loadAccountFeed({ platform: "kg", kind: "featured", limit: 20, dayIndex: 0 }, deps);
    assert.deepEqual(adapterPages, [1, 1], "dayIndex=0 → 第 1 页（0%20+1）");
    assert.deepEqual(ids(day0a.items), ids(day0b.items), "同一天内容必须一致");

    // 3) 相邻两天：页码 +1、内容不同
    adapterPages.length = 0;
    const day1 = await loadAccountFeed({ platform: "kg", kind: "featured", limit: 20, dayIndex: 1 }, deps);
    assert.deepEqual(adapterPages, [2], "dayIndex=1 → 第 2 页");
    assert.notDeepEqual(ids(day0a.items), ids(day1.items), "跨天内容必须变化");

    // 4) 满 20 页绕回：dayIndex=20 → 0%20+1 = 第 1 页（与 day0 相同）
    adapterPages.length = 0;
    const day20 = await loadAccountFeed({ platform: "kg", kind: "featured", limit: 20, dayIndex: 20 }, deps);
    assert.deepEqual(adapterPages, [1], "dayIndex=20 → 第 1 页（20%20=0）");
    assert.deepEqual(ids(day20.items), ids(day0a.items), "绕回后与 day0 一致");

    assert.equal(base.items.length, 2);
});

test("tx featured：dayIndex 叠加到本地轮转窗口（同窗口稳定 / 跨天换窗 / 与手动轮次可叠加）", async () => {
    // 池子 60、窗口 20 → 3 个可用窗口（0:0-19 / 1:20-39 / 2:40-59）
    const qqPool = Array.from({ length: 60 }, (_, i) => ({
        id: `tx-${String(i).padStart(2, "0")}`,
        name: `歌单 ${i}`,
    }));
    const poolIds = qqPool.map((item) => item.id);
    const { deps } = singlePlatformDeps("tx", () => sheetPage([], "tx"), qqPool);

    const day0 = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, dayIndex: 0 }, deps);
    const day0b = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, dayIndex: 0 }, deps);
    const day1 = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, dayIndex: 1 }, deps);
    const day3 = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, dayIndex: 3 }, deps);

    assert.deepEqual(ids(day0.items), poolIds.slice(0, 20), "day0 = 第 1 个窗口");
    assert.deepEqual(ids(day0b.items), ids(day0.items), "同一天同窗口（稳定）");
    assert.deepEqual(ids(day1.items), poolIds.slice(20, 40), "day1 = 第 2 个窗口（跨天换窗）");
    assert.deepEqual(ids(day3.items), ids(day0.items), "day3 % 3 = 0，绕回第 1 个窗口");

    // 手动 rotateRound（Folia 换一批）仍在其上叠加：round=1 + day1(offset 1) = 窗口 2
    const manualPlusDay = await loadAccountFeed(
        { platform: "tx", kind: "featured", limit: 20, dayIndex: 1, rotateRound: 1 },
        deps,
    );
    assert.deepEqual(ids(manualPlusDay.items), poolIds.slice(40, 60), "手动轮次与日轮换可叠加");
});

test("qishui / bodian featured：对固定列表按天确定性打乱（同日同序 / 跨天变 / 不传保持原序）", async () => {
    const fixed = ["s0", "s1", "s2", "s3", "s4", "s5"];
    for (const platform of ["qishui", "bodian"]) {
        const { deps } = singlePlatformDeps(platform, () => sheetPage(fixed, platform));

        // 不传 dayIndex：原序（与改造前一致）
        const plain = await loadAccountFeed({ platform, kind: "featured", limit: 20 }, deps);
        assert.deepEqual(ids(plain.items), fixed, `${platform}：不传 dayIndex 应保持原序`);

        // 同一天两次：顺序一致
        const a = await loadAccountFeed({ platform, kind: "featured", limit: 20, dayIndex: 42 }, deps);
        const b = await loadAccountFeed({ platform, kind: "featured", limit: 20, dayIndex: 42 }, deps);
        assert.deepEqual(ids(a.items), ids(b.items), `${platform}：同一天顺序必须一致`);

        // 相邻两天：顺序不同（元素集合不变）
        const c = await loadAccountFeed({ platform, kind: "featured", limit: 20, dayIndex: 43 }, deps);
        assert.notDeepEqual(ids(a.items), ids(c.items), `${platform}：跨天顺序必须变化`);
        assert.deepEqual([...ids(a.items)].sort(), [...fixed].sort(), `${platform}：只是换序`);
    }
});

test("wy featured：不参与日轮换（页码与顺序都不变，保留天然个性化）", async () => {
    const fixed = ["wy-0", "wy-1", "wy-2", "wy-3"];
    const { deps, adapterPages } = singlePlatformDeps("wy", () => sheetPage(fixed, "wy"));

    const plain = await loadAccountFeed({ platform: "wy", kind: "featured", limit: 20 }, deps);
    const withDay = await loadAccountFeed({ platform: "wy", kind: "featured", limit: 20, dayIndex: 99 }, deps);

    // 页码始终是 1（home 不传 page），日种子不改变 wy 的页码
    assert.deepEqual(adapterPages, [1, 1], "wy 的页码不因 dayIndex 变化");
    // 顺序也不被打乱
    assert.deepEqual(ids(withDay.items), ids(plain.items), "wy 顺序不因 dayIndex 变化");
});
