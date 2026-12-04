/**
 * @file 本地音乐「播放缓存」纯函数单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/local-music/__tests__/cache-key.test.ts`
 *
 * 只 import `../cache-key`（**零运行期依赖**的纯计算模块）。
 * **不碰 Dexie / window / IPC / electron** —— 这也是把这三个函数从 `index.ts`
 * 拆出来的原因（`index.ts` 顶层就 import 了 Dexie、`window["@shared/app-config"]`、
 * Comlink，纯 Node 里直接 import 会当场崩）。
 *
 * 缓存键与文件名的契约（真源：`shared/media-cache/main/index.ts`）：
 * - 键：`${platform}:${songId}:${quality}`
 * - 文件名：`key.replace(/[^\w.-]/g, "_") + ".mdc"` —— `:` 被转义成 `_`
 *
 * 覆盖：
 * 1. `splitCacheKey`：冒号切分口径（中间整体是 songId）+ 各异常形态的实际返回值；
 * 2. `parseCacheKeyFromFileName`：档位后缀**长度倒序**匹配（`atmos_plus` 不被截断）；
 * 3. `dropCacheDuplicates`：下载优先的六条判定；
 * 4. 往返一致性：key → 文件名 → key，证明两个方向互为逆运算。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    CACHE_FILE_POSTFIX,
    dropCacheDuplicates,
    parseCacheKeyFromFileName,
    splitCacheKey,
} from "../cache-key";

/**
 * 复刻主进程的文件名生成表达式。
 *
 * **刻意手写而不是 import**：真源在 `shared/media-cache/main/index.ts`，那个模块
 * 顶层 `import { app, protocol } from "electron"`，纯 Node 测试里 import 不了。
 * 表达式逐字照抄（注意 `\w` 保留字母/数字/下划线，`:` 与空格等都会被换成 `_`）；
 * 一旦那边改了转义规则，本测试的往返断言就会失配 —— 这正是它的价值。
 *
 * @param key 缓存键
 * @returns 缓存文件名
 */
function fileNameFromKey(key: string): string {
    return key.replace(/[^\w.-]/g, "_") + CACHE_FILE_POSTFIX;
}

/** 造一条「播放缓存」条目（`platform` 与下载条目一样都是 local） */
function cacheItem(
    id: string,
    cacheKey: string | undefined,
    title = "同名歌",
): IMusic.IMusicItem {
    const item: IMusic.IMusicItem = {
        platform: "local",
        id,
        title,
        artist: "未知作者",
        album: "未知专辑",
        localPath: `F:/Music/cache/${id}.mdc`,
        "$$localPath": `F:/Music/cache/${id}.mdc`,
        "$$cacheFile": true,
        url: `melodock-cache://local/${encodeURIComponent(cacheKey ?? "")}`,
    };
    if (cacheKey !== undefined) {
        item["$$cacheKey"] = cacheKey;
    }
    return item;
}

/** 造一条「已下载」条目（普通本地文件，没有 `$$cacheFile`） */
function downloadItem(id: string, file = "D:/Music/同名歌-歌手.flac"): IMusic.IMusicItem {
    return {
        platform: "local",
        id,
        title: "同名歌",
        artist: "某歌手",
        localPath: file,
        "$$localPath": file,
        url: `file:///${file}`,
    };
}

// ---------------------------------------------------------------------------
// 1. splitCacheKey
// ---------------------------------------------------------------------------

test("[cache-key] splitCacheKey 按「第一段 platform + 最后一段 quality」切分", () => {
    assert.deepEqual(splitCacheKey("wy:123:standard"), ["wy", "123"], "常规三段的中间段就是 songId");
});

test("[cache-key] splitCacheKey 中间整体是 songId（songId 可含冒号）", () => {
    // 绝不能 split(":") 后取固定下标 —— 那样会得到 ["tx", "abc"] 而丢掉 "def"
    assert.deepEqual(splitCacheKey("tx:abc:def:high"), ["tx", "abc:def"]);
});

test("[cache-key] splitCacheKey 异常形态一律返回空数组", () => {
    assert.deepEqual(splitCacheKey(""), [], "空串直接短路");
    assert.deepEqual(splitCacheKey("abc"), [], "无冒号（first === -1）");
    assert.deepEqual(splitCacheKey("wy:123"), [], "只有一段分隔：最后一段不存在，last <= first + 1");
    assert.deepEqual(splitCacheKey(":123:high"), [], "冒号在第一格：platform 为空，first <= 0");
    assert.deepEqual(splitCacheKey("wy::high"), [], "中间为空：last <= first + 1");
});

// ---------------------------------------------------------------------------
// 2. parseCacheKeyFromFileName
// ---------------------------------------------------------------------------

test("[cache-key] parseCacheKeyFromFileName 还原常规缓存文件名", () => {
    assert.equal(parseCacheKeyFromFileName("wy_123_standard.mdc"), "wy:123:standard");
    assert.equal(
        parseCacheKeyFromFileName("tx_000hHhHq29dCNY_master.mdc"),
        "tx:000hHhHq29dCNY:master",
        "songId 大小写必须原样保留（真实 id 是大小写敏感的）",
    );
});

test("[cache-key] parseCacheKeyFromFileName 档位按长度倒序匹配：atmos_plus 不被截断", () => {
    // 这是长度倒序匹配的关键用例：若先比 "plus"/"atmos" 之类的短后缀，
    // 会把档位截成 "plus" 或 "atmos"，key 就拼错了。
    assert.equal(
        parseCacheKeyFromFileName("tx_0011viXr4MQvM2_atmos_plus.mdc"),
        "tx:0011viXr4MQvM2:atmos_plus",
    );
    assert.equal(
        parseCacheKeyFromFileName("wy_1304875459_jymaster.mdc"),
        "wy:1304875459:jymaster",
        "jymaster 不能被误判成 master",
    );
    assert.equal(
        parseCacheKeyFromFileName("wy_1304875459_jyeffect.mdc"),
        "wy:1304875459:jyeffect",
    );
});

test("[cache-key] parseCacheKeyFromFileName 短档位与 songId 含下划线", () => {
    assert.equal(parseCacheKeyFromFileName("tx_abc_sky.mdc"), "tx:abc:sky");
    assert.equal(parseCacheKeyFromFileName("tx_abc_low.mdc"), "tx:abc:low");
    // songId 自身带下划线：中间全部段都归 songId
    assert.equal(parseCacheKeyFromFileName("tx_abc_def_high.mdc"), "tx:abc_def:high");
});

test("[cache-key] parseCacheKeyFromFileName 大小写不敏感（后缀与档位）", () => {
    assert.equal(
        parseCacheKeyFromFileName("WY_123_HIGH.MDC"),
        "WY:123:high",
        "文件名后缀与档位按小写比对，platform / songId 保留原大小写",
    );
});

test("[cache-key] parseCacheKeyFromFileName 不是缓存文件名时返回 null", () => {
    assert.equal(parseCacheKeyFromFileName("foo.mdc"), null, "没有档位后缀，解不出");
    assert.equal(parseCacheKeyFromFileName("a_b.mdc"), null, "两段但没有合法档位后缀");
    assert.equal(parseCacheKeyFromFileName(""), null, "空串");
    assert.equal(parseCacheKeyFromFileName("_133445_high.mdc"), null, "platform 为空");
    assert.equal(parseCacheKeyFromFileName("tx__high.mdc"), null, "songId 为空");
});

// ---------------------------------------------------------------------------
// 3. dropCacheDuplicates
// ---------------------------------------------------------------------------

test("[cache-key] 有下载 + 有缓存：只保留下载条目", () => {
    const items = [
        cacheItem("cache-md5-1", "tx:001:high"),
        downloadItem("dl-md5-1"),
    ];
    const result = dropCacheDuplicates(items, new Set(["tx:001"]));

    assert.equal(result.length, 1, "重复的那条必须消失");
    assert.equal(result[0].id, "dl-md5-1", "留下的是下载条目，不是缓存条目");
});

test("[cache-key] 只有缓存、没有下载：照常保留（反向不动）", () => {
    const items = [cacheItem("cache-md5-2", "wy:222:master")];
    const result = dropCacheDuplicates(items, new Set(["tx:001"]));

    assert.equal(result.length, 1);
    assert.equal(result[0].id, "cache-md5-2");
});

test("[cache-key] 缓存键里的 songId 含冒号也能命中", () => {
    const items = [cacheItem("cache-md5-3", "tx:abc:def:high")];

    const hit = dropCacheDuplicates(items, new Set(["tx:abc:def"]));
    assert.equal(hit.length, 0, "「第一段 platform + 中间整体 songId」命中 → 丢弃");

    // 反证：如果退化成「按固定下标切」，这里会被误判成命中 tx:abc
    const miss = dropCacheDuplicates(items, new Set(["tx:abc"]));
    assert.equal(miss.length, 1, "tx:abc 不等于 tx:abc:def，不能误杀");
});

test("[cache-key] $$cacheKey 解析失败时原样保留（宁多不误删）", () => {
    const noKey = cacheItem("cache-md5-4a", undefined);
    const brokenKey = cacheItem("cache-md5-4b", "garbage");

    const result = dropCacheDuplicates(
        [noKey, brokenKey],
        new Set(["tx:001", "wy:222"]),
    );
    assert.deepEqual(
        result.map((item) => item.id),
        ["cache-md5-4a", "cache-md5-4b"],
        "没有键 / 键不合法都不该被过滤掉",
    );
});

test("[cache-key] 非缓存条目永不过滤（哪怕 id 撞上）", () => {
    // 下载条目本身不带 $$cacheFile，无论下载集合里有什么都必须留下
    const items = [
        downloadItem("dl-md5-5a"),
        cacheItem("cache-md5-5b", "tx:001:high"),
    ];
    const result = dropCacheDuplicates(items, new Set(["tx:001"]));

    assert.equal(result.length, 1);
    assert.equal(result[0].id, "dl-md5-5a");
});

test("[cache-key] 只按 platform + songId 精确比对，不按标题模糊匹配", () => {
    // 两条标题完全相同、但 platform+songId 不同 → 是两首歌，不能互相顶掉
    const items = [cacheItem("cache-md5-6", "tx:999:high", "同名歌")];
    const result = dropCacheDuplicates(items, new Set(["tx:001"]));

    assert.equal(result.length, 1);
    assert.equal(result[0].id, "cache-md5-6");
});

test("[cache-key] 下载集合为空时原样返回同一引用（零成本早退）", () => {
    const items = [cacheItem("cache-md5-7", "tx:001:high")];
    const result = dropCacheDuplicates(items, new Set());

    assert.equal(result, items, "必须是同一引用，不要造新数组");
});

test("[cache-key] 空数组与顺序保持", () => {
    assert.deepEqual(dropCacheDuplicates([], new Set(["tx:001"])), [], "空入参空出参");

    const items = [
        cacheItem("cache-md5-8a", "tx:001:high"),
        downloadItem("dl-md5-8b"),
        cacheItem("cache-md5-8c", "wy:222:low"),
    ];
    const result = dropCacheDuplicates(items, new Set(["tx:001"]));
    assert.deepEqual(
        result.map((item) => item.id),
        ["dl-md5-8b", "cache-md5-8c"],
        "保留下来的条目保持原顺序",
    );
});

// ---------------------------------------------------------------------------
// 4. 往返一致性：key → 文件名 → key
// ---------------------------------------------------------------------------

test("[cache-key] 通用容器扩展名（.mp3/.flac/.ogg/.m4a）也能反解缓存键", () => {
    // 2026-12-02 起缓存按源实际编码落盘，文件名不再是 .mdc
    assert.equal(parseCacheKeyFromFileName("wy_123_standard.mp3"), "wy:123:standard");
    assert.equal(parseCacheKeyFromFileName("tx_000hHhHq29dCNY_master.flac"), "tx:000hHhHq29dCNY:master");
    assert.equal(
        parseCacheKeyFromFileName("tx_0011viXr4MQvM2_atmos_plus.m4a"),
        "tx:0011viXr4MQvM2:atmos_plus",
    );
    assert.equal(parseCacheKeyFromFileName("wy_1304875459_jymaster.OGG"), "wy:1304875459:jymaster");
    assert.equal(parseCacheKeyFromFileName("wy_1304875459_jymaster.opus"), "wy:1304875459:jymaster");
});

test("[cache-key] 通用容器名但反解不出：仍返回 null（不误判）", () => {
    assert.equal(parseCacheKeyFromFileName("普通歌曲.mp3"), null);
    assert.equal(parseCacheKeyFromFileName("foo.flac"), null);
});

test("[cache-key] 代表性 key 往返一致（含长短档位）", () => {
    const keys = [
        "wy:123:standard",
        "tx:000hHhHq29dCNY:master",
        "tx:0011viXr4MQvM2:atmos_plus",
        "wy:1304875459:jymaster",
        "wy:1304875459:jyeffect",
        "tx:abc:sky",
        "tx:abc:low",
        "tx:abc:super",
        "tx:abc:high",
    ];

    for (const key of keys) {
        const fileName = fileNameFromKey(key);
        assert.equal(
            parseCacheKeyFromFileName(fileName),
            key,
            `${key} → ${fileName} 应能还原回自身`,
        );
    }
});

test("[cache-key] songId 含下划线时往返一致（转义无损）", () => {
    // 文件名里的 `_` 既可能是转义出来的，也可能是 songId 自带的；
    // 因为切分规则是「第一段 platform、最后一段 quality、中间整体 songId」，
    // 所以这种情况下反解仍然准确。
    const key = "tx:abc_def:high";
    const fileName = fileNameFromKey(key);
    assert.equal(fileName, "tx_abc_def_high.mdc");
    assert.equal(parseCacheKeyFromFileName(fileName), key);
});

test("[cache-key] 已知有损场景：songId 含冒号时往返会退化（记录现状，不修）", () => {
    /**
     * `:` 与 `_` 都映射成 `_`，是有损转义：`tx:abc:def:high` 与 `tx:abc_def:high`
     * 会算出**同一个文件名**。反解只能得到其中一种写法。
     *
     * 现状：反解结果是 `tx:abc_def:high`（多出来的冒号变成下划线，进了 songId）。
     * 实际影响可控 —— 渲染进程**优先用 index.json 里的原始 key**，文件名反解只用于
     * 索引里查不到的孤儿文件，而那类文件本来就没有权威 key 可比。
     */
    const key = "tx:abc:def:high";
    const fileName = fileNameFromKey(key);
    assert.equal(fileName, "tx_abc_def_high.mdc");
    assert.equal(
        parseCacheKeyFromFileName(fileName),
        "tx:abc_def:high",
        "与 tx:abc_def:high 撞名，反解回不来原来的冒号形态",
    );
});
