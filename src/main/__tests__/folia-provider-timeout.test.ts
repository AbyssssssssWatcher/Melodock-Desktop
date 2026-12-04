/**
 * @file main/__tests__/folia-provider-timeout.test.ts
 * @description `/melo/provider/*` 应答预算的单测。
 *
 * 守的是缺陷 A 的第一层根因：**所有 action 共用一个 10 秒超时**。
 * 打平台的 action（日推 / 探索 / 搜索）在慢网下必然超过它，于是桥把
 * 「慢」当成「没有数据」返回空 —— 推荐 / 探索 / 搜索页于是永远空。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-provider-timeout.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    PROVIDER_TIMEOUT_DEFAULT_MS,
    PROVIDER_TIMEOUT_HEAVY_MS,
    PROVIDER_TIMEOUT_LIGHT_MS,
    PROVIDER_TIMEOUT_MEDIUM_MS,
    providerRequestKey,
    resolveProviderTimeoutMs,
} from "../folia/provider-timeout";

test("打平台的 action 拿到「重」预算，且明显大于旧的 10 秒", () => {
    for (const action of [
        "daily",
        "personalFm",
        "recommendedPlaylists",
        "explore",
        "search",
        "artist",
        "accountFeed",
        "accountAlbums",
    ]) {
        assert.equal(resolveProviderTimeoutMs(action), PROVIDER_TIMEOUT_HEAVY_MS, action);
        assert.ok(PROVIDER_TIMEOUT_HEAVY_MS > 10_000, `${action} 的预算必须大于旧的 10 秒`);
    }
});

test("纯本地的 action 仍然是「轻」预算（毫秒级读不该让用户干等）", () => {
    for (const action of ["local", "playlists", "albums", "favoriteState", "toggleFavorite"]) {
        assert.equal(resolveProviderTimeoutMs(action), PROVIDER_TIMEOUT_LIGHT_MS, action);
    }
    assert.ok(PROVIDER_TIMEOUT_LIGHT_MS <= 10_000);
});

test("既可能本地、也可能打平台的 action 用「中」预算", () => {
    for (const action of ["playlistTracks", "albumTracks", "song", "audioSource", "lyrics"]) {
        assert.equal(resolveProviderTimeoutMs(action), PROVIDER_TIMEOUT_MEDIUM_MS, action);
    }
    assert.ok(
        PROVIDER_TIMEOUT_MEDIUM_MS > PROVIDER_TIMEOUT_LIGHT_MS
        && PROVIDER_TIMEOUT_MEDIUM_MS < PROVIDER_TIMEOUT_HEAVY_MS,
    );
});

test("未知 / 空 action：回落默认预算（改造前行为）", () => {
    assert.equal(resolveProviderTimeoutMs(""), PROVIDER_TIMEOUT_DEFAULT_MS);
    assert.equal(resolveProviderTimeoutMs("something-new"), PROVIDER_TIMEOUT_DEFAULT_MS);
    assert.equal(resolveProviderTimeoutMs(undefined as unknown as string), PROVIDER_TIMEOUT_DEFAULT_MS);
});

test("providerRequestKey：参数顺序不同也是同一个键（可合并）", () => {
    const left = providerRequestKey("playlistTracks", { id: "sheet:1", offset: 0, limit: 200 });
    const right = providerRequestKey("playlistTracks", { limit: 200, id: "sheet:1", offset: 0 });

    assert.equal(left, right);
});

test("providerRequestKey：action / 参数不同就是不同的键（绝不能错并）", () => {
    assert.notEqual(
        providerRequestKey("daily", {}),
        providerRequestKey("personalFm", {}),
    );
    assert.notEqual(
        providerRequestKey("playlistTracks", { id: "sheet:1" }),
        providerRequestKey("playlistTracks", { id: "sheet:2" }),
    );
    assert.notEqual(
        providerRequestKey("playlistTracks", { offset: 0 }),
        providerRequestKey("playlistTracks", { offset: 200 }),
    );
});

test("providerRequestKey：参数无法序列化时退化成每次独立的键", () => {
    const cyclic: Record<string, unknown> = { id: "cyc" };
    cyclic.self = cyclic;

    const first = providerRequestKey("search", cyclic);
    const second = providerRequestKey("search", cyclic);

    assert.notEqual(first, second, "不可序列化的参数不能被错并成一次请求");
});

test("providerRequestKey：undefined / null / NaN / Infinity / 函数 两两不同键", () => {
    /**
     * 这五种值经 `JSON.stringify` 之后都变成 `null`，会被误并成一次请求 ——
     * 而它们在渲染层的语义并不相同（`limit: undefined` 走默认 60，
     * `limit: null` 被 `Number(null)` 算成 0，取 0 条）。
     */
    const values: unknown[] = [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, () => 0];
    const keys = values.map((value) => providerRequestKey("playlistTracks", { limit: value }));

    assert.equal(new Set(keys).size, values.length, `五种值必须是五个不同的键：${keys.join(" | ")}`);
});

test("providerRequestKey：数字 -0 与 0、Infinity 与 -Infinity 也不同键", () => {
    assert.notEqual(
        providerRequestKey("a", { offset: -0 }),
        providerRequestKey("a", { offset: 0 }),
    );
    assert.notEqual(
        providerRequestKey("a", { offset: Number.POSITIVE_INFINITY }),
        providerRequestKey("a", { offset: Number.NEGATIVE_INFINITY }),
    );
});

test("providerRequestKey：嵌套对象 / 数组乱序仍是同键，值不同则不同键", () => {
    const left = providerRequestKey("search", { query: "a", filter: { platform: "wy", kind: "song" } });
    const right = providerRequestKey("search", { filter: { kind: "song", platform: "wy" }, query: "a" });
    const different = providerRequestKey("search", { query: "a", filter: { platform: "tx", kind: "song" } });

    assert.equal(left, right);
    assert.notEqual(left, different);

    assert.equal(
        providerRequestKey("search", { tags: ["a", "b"] }),
        providerRequestKey("search", { tags: ["a", "b"] }),
    );
    assert.notEqual(
        providerRequestKey("search", { tags: ["a", "b"] }),
        providerRequestKey("search", { tags: ["a,b"] }),
    );
});

test("providerRequestKey：字符串「1」与数字 1 不同键（类型标记生效）", () => {
    assert.notEqual(
        providerRequestKey("playlistTracks", { id: "1" }),
        providerRequestKey("playlistTracks", { id: 1 }),
    );
    assert.notEqual(
        providerRequestKey("playlistTracks", { id: "true" }),
        providerRequestKey("playlistTracks", { id: true }),
    );
});
