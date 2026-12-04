/**
 * @file 歌手搜索（`searchArtists`）匹配判据单测 —— 只锁 wy
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/artist-search.test.ts`
 *
 * ## 为什么这个文件单独存在
 *
 * 「**歌手候选只做保守剔除，绝不按数量重排**」这条结论是三条线（wy / tx / kw）
 * 用真实数据反复打穿两轮才定下来的：
 * 1. 最初按 `songCount` 降序挑「更像真人」的 → tx 上 `AC/DC` 主唱 654 首压过乐队 552 首；
 * 2. 再试「多个精确同名取数量最大」→ `玛莎` 的同名幽灵号报 27 首、**比真歌手还高**；
 * 3. kw 侧还发现 tx 的死号能报 833 首 / 370 张专辑 —— 数量信号和「有没有作品」不相关。
 *
 * 但这些依据当时只活在注释和对话里。后来人看到 `IRemoteArtistBrief.songCount` 躺着，
 * 极大概率会想「按数量排一下更稳」。**本文件是唯一能拦住这一步的东西**：
 * 第 5、6 条故意让平台首条的 `songCount` **小于**后续候选，断言仍然选首条。
 *
 * ## 约定
 *
 * 1. 全离线：`request` 注入桩，断言里还会检查**调用次数**（拼接串守卫的价值是「不打网络」，
 *    只断言返回值的话，把守卫改成「先请求再筛」也照样绿 —— 那就白测了）；
 * 2. fixture 用**真实响应结构 + 真实数值**（id / songCount 都来自 2026-11-09 的实测）；
 * 3. 不测 `getArtistDetail` / `getArtistSongs` / `getAlbumDetail` 的映射（各有既有用例覆盖），
 *    这里只测「搜索结果的筛选与顺序」这一件事。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createWyAdapter } from "../wy";
import type {
    AdapterRequest,
    IAdapterRequestOptions,
    IAdapterResponse,
    IRemoteArtistBrief,
} from "../../types";

/** 静默 logger：避免用例覆盖 info/warn 分支时把日志刷到测试输出里 */
const SILENT_LOGGER = {
    info: (): void => undefined,
    warn: (): void => undefined,
};

/** 造一条成功响应（数据已解析成对象） */
function ok(data: unknown): IAdapterResponse<unknown> {
    return {
        data,
        status: 200,
        url: "",
        rawText: JSON.stringify(data),
        verdict: "ok",
        elapsedMs: 1,
    };
}

/** 平台歌手对象（只声明断言会用到的字段，其余按实测形状补齐） */
function rawArtist(id: number, name: string, musicSize: number, albumSize = 1, alias: string[] = []) {
    return {
        id,
        name,
        picUrl: `https://p2.music.126.net/${id}.jpg`,
        alias,
        alia: alias,
        albumSize,
        musicSize,
        picId: id,
    };
}

/** `search/get/web?type=100` 的成功响应 */
function artistSearchResponse(artists: ReturnType<typeof rawArtist>[]) {
    return ok({ result: { artistCount: artists.length, artists }, code: 200 });
}

/**
 * 造请求桩：按 handler 顺序逐个消费，记录每次调用（`params.s` 就是实际搜索词）。
 *
 * @param handlers 每次请求依次调用的响应工厂
 */
function createRequest(handlers: Array<(options: IAdapterRequestOptions) => IAdapterResponse<unknown>>) {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        const handler = handlers[Math.min(calls.length - 1, handlers.length - 1)];
        if (!handler) {
            throw new Error(`未覆盖的请求：${options.url}`);
        }
        return handler(options);
    };
    return { request, calls };
}

/** 跑一次 `searchArtists`（默认 limit=5，与上层 `SEARCH_LIMIT` 一致） */
async function search(
    handlers: Array<(options: IAdapterRequestOptions) => IAdapterResponse<unknown>>,
    keyword: string,
    limit?: number,
) {
    const { request, calls } = createRequest(handlers);
    const adapter = createWyAdapter({ request, logger: SILENT_LOGGER });
    assert.ok(adapter.searchArtists, "wy 未实现 searchArtists");
    const result = await adapter.searchArtists(keyword, limit);
    return { result, calls };
}

/** 断言结果里出现的名字（顺序敏感） */
function names(result: IRemoteArtistBrief[]): string[] {
    return result.map((item) => item.name);
}

/* -------------------------------------------------------------------------
 * 一、同名山寨号压制（完全同名 + <20 首 + 存在 ≥50 首的相关候选 → 剔除）
 * ---------------------------------------------------------------------- */

test("wy 搜索 · 邓紫棋：4 个同名山寨号被剔除，只剩真身 G.E.M.邓紫棋", async () => {
    // 实测原样：平台前 5 是 1 个真身（420 首）+ 4 个叫「邓紫棋」的粉丝号（7/3/3/10 首）。
    // 上层 picker 是「精确同名优先」，不压制的话会选中那个 7 首的空壳页。
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(7763, "G.E.M.邓紫棋", 420, 58, ["G.E.M.", "Gloria Tang"]),
                    rawArtist(62017015, "邓紫棋", 7),
                    rawArtist(123806118, "邓紫棋", 3),
                    rawArtist(98983615, "邓紫棋", 3),
                    rawArtist(98018108, "邓紫棋", 10),
                ]),
        ],
        "邓紫棋",
    );

    assert.equal(result.length, 1, "同名山寨号应全部剔除，只留真身");
    assert.equal(result[0]?.id, "7763");
    assert.equal(result[0]?.name, "G.E.M.邓紫棋");
    assert.equal(result[0]?.songCount, 420);
    assert.deepEqual(result[0]?.alias, ["G.E.M.", "Gloria Tang"]);
    // 头像换大图（平台常带 ?param=130y130，必须被替换掉）
    assert.equal(result[0]?.avatar, "https://p2.music.126.net/7763.jpg?param=500y500");
});

test("wy 搜索 · 五月天：不误伤（真团 802 首 vs 同名成员 60 首，成员必须保留）", async () => {
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(13193, "五月天", 802, 66, ["Mayday"]),
                    rawArtist(1875, "五月天 阿信", 60, 10, ["陈信宏", "Ashin"]),
                    rawArtist(190012, "五月天 怪兽", 15, 2),
                    rawArtist(48923647, "五月天阿信", 1),
                    rawArtist(59627863, "五月天呐", 1),
                ]),
        ],
        "五月天",
    );

    assert.equal(result.length, 5, "一条都不该被剔（都是 ≥20 首或非完全同名）");
    assert.equal(result[0]?.name, "五月天");
    assert.equal(result[0]?.id, "13193");
    // 关键反例：阿信 60 首 < 802 首，但它是**真歌手**，压制规则绝不能碰它
    assert.ok(names(result).includes("五月天 阿信"));
});

test("wy 搜索 · Beyond：不误伤（同名 238 首那条 ≥20 首，必须保留）", async () => {
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(11127, "Beyond", 2603, 144),
                    rawArtist(12976936, "Beyond", 238, 43),
                    rawArtist(85548, "Above & Beyond", 8594, 594),
                    rawArtist(74645, "Styles of Beyond", 186, 10),
                    rawArtist(12248096, "World Beyond", 68, 10),
                ]),
        ],
        "Beyond",
    );

    assert.equal(result.length, 5);
    assert.equal(result[0]?.id, "11127", "平台首条就是正主");
    // 两个完全同名的 Beyond 都在阈值之上 → 不触发压制
    assert.equal(names(result).filter((name) => name === "Beyond").length, 2);
});

/* -------------------------------------------------------------------------
 * 二、【核心】零重排：平台首条 songCount 更小时，仍然选首条
 *
 * 这两条一红，就说明有人把「按歌曲数排序」加回去了 —— 那正是被数据打穿两轮的旧设计。
 * ---------------------------------------------------------------------- */

test("wy 搜索 · Taylor：平台首条 Taylor Swift(1891) 必须压过 James Taylor(2026)", async () => {
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(44266, "Taylor Swift", 1891, 212),
                    rawArtist(1, "Mike Taylor", 443, 20),
                    rawArtist(2, "Kim Taylor", 112, 8),
                    rawArtist(3, "Allan Taylor", 368, 20),
                    // ⚠️ 这条歌曲数比首条**更大**；按数量排序会把它顶到第一
                    rawArtist(4, "James Taylor", 2026, 30),
                ]),
        ],
        "Taylor",
    );

    // 断言**完整顺序**而不只是第 0 条：任何位置的重排（包括「同档内按数量排」）都会红
    assert.deepEqual(names(result), [
        "Taylor Swift",
        "Mike Taylor",
        "Kim Taylor",
        "Allan Taylor",
        "James Taylor",
    ]);
    assert.equal(result[0]?.name, "Taylor Swift", "首条必须是平台首条，不许按 songCount 重排");
    assert.equal(result[0]?.songCount, 1891);
    // 若被按数量降序排过，James Taylor(2026) 会变成第一个
    assert.notEqual(result[0]?.name, "James Taylor");
});

test("wy 搜索 · 石头：平台首条 石头(195) 必须压过 小石头和孩子们(1120)", async () => {
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(5084, "石头", 195),
                    // ⚠️ 5.7 倍歌曲数，按数量排序必翻车（tx 侧同形态真回归过）
                    rawArtist(1145026, "小石头和孩子们", 1120),
                ]),
        ],
        "石头",
    );

    assert.deepEqual(names(result), ["石头", "小石头和孩子们"]);
    assert.equal(result[0]?.name, "石头");
    assert.equal(result[0]?.id, "5084");
});

test("wy 搜索 · 【合成】同相关性档位内也不许按 songCount 排（平台首条歌更少时仍在前）", async () => {
    // 上面的 Taylor / 石头 挡的是「整体按数量降序」（历史 bug）。
    // 但还有更隐蔽的变体：「同档位内再按数量排」—— 只有让**两条候选档位相同**才能测出来。
    // 这里用两条完全同名（档位都是「精确同名」）的合成数据：平台把 238 首的排在前，
    // 若实现里还有 songCount 参与比较，1200 首那条会顶到前面 → 本用例必红。
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(12976936, "Beyond", 238, 43),
                    rawArtist(11127, "Beyond", 1200, 144),
                ]),
        ],
        "Beyond",
    );

    assert.deepEqual(
        result.map((item) => item.songCount),
        [238, 1200],
        "同档内必须保持平台原序，不许拿 songCount 当比较键",
    );
});

/* -------------------------------------------------------------------------
 * 三、多歌手拼接串守卫：**0 请求**返回空（不是「请求完再筛」）
 * ---------------------------------------------------------------------- */

test("wy 搜索 · 拼接串「周杰伦 / 杨瑞代」→ 返回空且**一个请求都不发**", async () => {
    const { result, calls } = await search(
        [
            () => {
                // 如果实现改成「先请求再筛」，这里会被调用 → 用例必须红
                throw new Error("拼接串守卫不应发出任何请求");
            },
        ],
        "周杰伦 / 杨瑞代",
    );

    assert.deepEqual(result, []);
    assert.equal(calls.length, 0, "守卫命中必须 0 请求（省流量 + 不依赖平台行为）");
});

test("wy 搜索 · 拼接串「周杰伦&温岚」（中文相邻 &，无空格）→ 0 请求", async () => {
    const { result, calls } = await search([() => artistSearchResponse([])], "周杰伦&温岚");

    assert.deepEqual(result, []);
    assert.equal(calls.length, 0);
});

test("wy 搜索 · 英文合唱标记「Taylor Swift feat. Brendon Urie」→ 0 请求", async () => {
    const { result, calls } = await search(
        [() => artistSearchResponse([])],
        "Taylor Swift feat. Brendon Urie",
    );

    assert.deepEqual(result, []);
    assert.equal(calls.length, 0);
});

/* -------------------------------------------------------------------------
 * 四、ASCII 真名豁免 / 方向筛 / 括号补充重试
 * ---------------------------------------------------------------------- */

test("wy 搜索 · AC/DC：名字自带分隔符，但它是真歌手，不许被守卫误杀", async () => {
    const { result, calls } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(10057, "AC/DC", 1728, 100),
                    rawArtist(10058, "AC/DC Tribute", 20),
                    rawArtist(10059, "AC DC", 3),
                    rawArtist(10060, "AC/DC Live", 5),
                ]),
        ],
        "AC/DC",
    );

    assert.equal(calls.length, 1, "纯 ASCII 名字不该触发拼接串守卫");
    assert.equal(result[0]?.name, "AC/DC");
});

test("wy 搜索 · Above & Beyond：同上，& 出现在 ASCII 名里也要放行", async () => {
    const { result, calls } = await search(
        [() => artistSearchResponse([rawArtist(85548, "Above & Beyond", 8594, 594)])],
        "Above & Beyond",
    );

    assert.equal(calls.length, 1);
    assert.equal(result[0]?.name, "Above & Beyond");
});

test("wy 搜索 · 宇多田ヒカル：无关候选（椎名林檎/Charlie Puth/米津玄師/Sam Smith）必须丢掉", async () => {
    // 实测 wy 的 `type=100` 不保证条条相关：第 2~5 条与关键词毫无名字关系
    const { result } = await search(
        [
            () =>
                artistSearchResponse([
                    rawArtist(18122, "宇多田ヒカル", 862, 116, ["Hikaru Utada"]),
                    rawArtist(17635, "椎名林檎", 825, 89),
                    rawArtist(90331, "Charlie Puth", 423, 109),
                    rawArtist(159300, "米津玄師", 230, 49),
                    rawArtist(740216, "Sam Smith", 2585, 137),
                ]),
        ],
        "宇多田ヒカル",
    );

    assert.equal(result.length, 1);
    assert.equal(result[0]?.name, "宇多田ヒカル");
    // 反向包含也已移除：`Sam Smith` 的歌比它多，但名字无关 → 不进候选池
    assert.ok(!names(result).includes("Sam Smith"));
});

test("wy 搜索 · 括号补充「周杰伦（Jay Chou）」→ 先整串搜，空了再剥括号重搜", async () => {
    const { result, calls } = await search(
        [
            // 第 1 枪：整串（含括号）平台返回 0 条
            () => artistSearchResponse([]),
            // 第 2 枪：剥掉括号后命中，且首条是「周杰伦jay」这种同名小号
            () =>
                artistSearchResponse([
                    rawArtist(6452, "周杰伦", 591, 45, ["Jay Chou", "周董"]),
                    rawArtist(52198464, "周杰伦jay", 3),
                ]),
        ],
        "周杰伦（Jay Chou）",
    );

    assert.equal(calls.length, 2, "整串为空才允许补第二枪");
    assert.equal(calls[0]?.params?.s, "周杰伦（Jay Chou）");
    assert.equal(calls[1]?.params?.s, "周杰伦", "第二枪必须用剥掉括号的名字");
    assert.equal(result[0]?.id, "6452");
    assert.equal(result[0]?.name, "周杰伦");
});

/* -------------------------------------------------------------------------
 * 五、条数钳制（契约：默认 5，上限 30）
 * ---------------------------------------------------------------------- */

test("wy 搜索 · limit 钳制：缺省 5、上限 30、非法值回落 5", async () => {
    const cases: Array<{ limit?: number; expected: number }> = [
        { limit: undefined, expected: 5 },
        { limit: 3, expected: 3 },
        { limit: 100, expected: 30 },
        { limit: 0, expected: 5 },
        { limit: -2, expected: 5 },
    ];

    for (const item of cases) {
        const { calls } = await search([() => artistSearchResponse([])], "任意", item.limit);
        assert.equal(
            calls[0]?.params?.limit,
            item.expected,
            `limit=${String(item.limit)} 应被钳制成 ${item.expected}`,
        );
        // 歌手类型固定 100（1 是歌曲，写错会搜出一堆歌）
        assert.equal(calls[0]?.params?.type, 100);
    }
});
