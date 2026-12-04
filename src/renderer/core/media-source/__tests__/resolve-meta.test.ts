/**
 * @file 取址元信息单测（T08 Block E：E1–E5）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/resolve-meta.test.ts`
 *
 * `currentResolveMetaStore` 是播放条「来自网易云」小字的唯一数据源
 * （T09 会读它），所以这几条断言要卡住两件事：
 * ① `crossPlatform` 由**渲染侧比较**得出，不由主进程判断；
 * ② 失败/本地/切档位三种情况下 meta 必须正确清空或覆盖 ——
 *    留着上一首的 meta 会让小字显示错的平台。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { clearResolveMeta, currentResolveMetaStore, setResolveMeta } from "../store";

/** 造成功结果 */
function success(actualPlatform: string, extra: Partial<{
    sourceId: string;
    nativeQuality: string;
    verifiedAt: number;
}> = {}) {
    return {
        actualPlatform,
        sourceId: extra.sourceId ?? `s1::${actualPlatform}`,
        nativeQuality: extra.nativeQuality ?? "320k",
        verifiedAt: extra.verifiedAt,
    };
}

test("[E1] 同平台成功：crossPlatform = false", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "wy", id: "1" }, success("wy"));
    const meta = currentResolveMetaStore.getValue();
    assert.equal(meta?.crossPlatform, false);
    assert.equal(meta?.songPlatform, "wy");
    assert.equal(meta?.actualPlatform, "wy");
});

test("[E2] 跨平台兜底成功：crossPlatform = true（UI 显示「来自 XX」的唯一依据）", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "tx", id: "m1" }, success("wy", { sourceId: "xinghai::wy" }));
    const meta = currentResolveMetaStore.getValue();
    assert.equal(meta?.crossPlatform, true);
    assert.equal(meta?.songPlatform, "tx");
    assert.equal(meta?.actualPlatform, "wy");
});

test("[E3] 本地音乐：meta 必须为 null（不显示「来自本地」这种废话）", () => {
    setResolveMeta({ platform: "wy", id: "1" }, success("wy"));
    assert.notEqual(currentResolveMetaStore.getValue(), null);

    clearResolveMeta();
    assert.equal(currentResolveMetaStore.getValue(), null);
});

test("[E4] 切档位重取址：nativeQuality 与 verifiedAt 必须被覆盖", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "wy", id: "1" }, success("wy", { nativeQuality: "320k", verifiedAt: 1000 }));
    const first = currentResolveMetaStore.getValue();
    assert.equal(first?.nativeQuality, "320k");

    setResolveMeta({ platform: "wy", id: "1" }, success("wy", { nativeQuality: "flac", verifiedAt: 2000 }));
    const second = currentResolveMetaStore.getValue();
    assert.equal(second?.nativeQuality, "flac", "角标必须显示**新**档位，否则会一直显示旧档位");
    assert.equal(second?.verifiedAt, 2000);
    assert.ok((second?.verifiedAt ?? 0) > (first?.verifiedAt ?? 0));
});

test("[E5] 失败清空：避免播放条继续显示上一首的来源", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "tx", id: "m1" }, success("wy"));
    assert.equal(currentResolveMetaStore.getValue()?.crossPlatform, true);

    clearResolveMeta();
    assert.equal(currentResolveMetaStore.getValue(), null);
});

test("[E6] 空 platform 不产生跨平台误判（防御性）", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "", id: "x" }, success("wy"));
    const meta = currentResolveMetaStore.getValue();
    assert.equal(meta?.crossPlatform, false, "歌曲自身平台为空时不能判成跨平台");
});
