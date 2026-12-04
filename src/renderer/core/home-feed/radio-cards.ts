/**
 * @file renderer/core/home-feed/radio-cards.ts
 * @description
 * 首页「电台」区的**入口卡片**定义（纯逻辑，无 React / 无 IPC）。
 *
 * ## 为什么「电台」是入口卡片而不是歌曲流
 *
 * 「电台 / 私人 FM」本质上是**无限播放**：用户点一下就该一直听下去，而不是
 * 停在 10 首固定列表上。所以首页这一区展示的是一排「频道卡片」，点进去
 * 直接进刷歌模式（`startShuffleMode`），由平台自己持续供歌。
 *
 * 各平台能提供的频道并不一样（按真实能力给，拿不到就**不给这张卡**，不造假）。
 * 2026-12-01 用户口径（卡片名 / 张数以这里为准）：
 *
 * | 平台 | 卡片 |
 * | --- | --- |
 * | wy 网易云 | 私人漫游 |
 * | tx QQ音乐 | 猜你喜欢（只保留这张，避免与「私人 FM / 刷歌」重复） |
 * | kg 酷狗 | 猜你喜欢（与 QQ 同名；底层仍是酷狗 personal_fm 通道） |
 * | qishui 汽水 | 为你推荐（**直接进刷歌**，不再是二级页入口） |
 * | bodian 波点 | 为你推荐（**直接进刷歌**，2026-12-01 起；底层 bodian `personal_fm`） |
 *
 * 2026-12-01 用户口径更新：
 * - 汽水「探索」卡已移除（二级页路由 `/main/radio-list/:platform/explore`
 *   仍保留，但首页不再有入口）。「探索」页本身未删，避免历史书签 / 深链失效。
 * - 汽水「为你推荐」由「进二级页列场景」改为**直接进刷歌模式**：3 个平台模式 +
 *   `feed_modes` 的全量场景已经并入刷歌页的「模式 / 场景」菜单
 *   （见 `core/shuffle-fm/platform-modes.ts`），二级页不再是该卡的入口。
 * - 波点「为你推荐」同样改为**直接进刷歌**：先按「能拿到歌就做」的口径验证了
 *   无限播放接口，确认可用后才改，不是猜的 ——
 *   `PlatformAdapter.getPersonalFm('bodian')` → 桥 `personal_fm` →
 *   包内 `service/music/recommendList`（`bodian-music-api/src/catalog.cjs`）；
 *   实测免登录即回 `{ musicList: [...] }`，同一实例连读两批各 6 首、**零重叠**
 *   （即真正的「无限流」而非固定列表），字段含 `id/songName/artist/album/albumPic120/duration`。
 *
 * ## 卡片动作只剩一种：`shuffle`（无限播放）
 *
 * - `shuffle`：私人漫游 / 猜你喜欢 / 汽水与波点的「为你推荐」全部属于这一类，
 *   点击后按设置项 `playMusic.defaultPlayMode` 决定「进刷歌」还是「固定队列播放」。
 * - 原先还有 `page`（内容型二级页入口，只有波点「为你推荐」用过）。波点这张卡改直进
 *   刷歌后**没有任何卡片会跳 `/main/radio-list/*`**，该动作类型与对应的导航分支
 *   一并删除（死代码清理）。`radio-list` 路由本身仍保留供历史深链 / 书签访问，
 *   见 `views/radio-list-view/index.tsx` 文件头。
 */

import type { HomeOnlinePlatform } from "./platform-modules";

/** 无限播放卡的数据通道 */
export type RadioShuffleChannel = "fm" | "guessYouLike";

/** 一张电台入口卡的动作（目前只有无限播放一种，见文件头的死代码清理说明） */
export type RadioCardAction = { kind: "shuffle"; channel: RadioShuffleChannel };

/** 一张电台入口卡 */
export interface IRadioCard {
    /** 稳定的卡片 key（用于 React key 与单测断言） */
    key: string;
    /** 卡面标题 */
    title: string;
    /** 卡面副标题（说明这个频道是什么） */
    description: string;
    /** 点击行为 */
    action: RadioCardAction;
}

/** 各平台「电台」区要展示的卡片（顺序即渲染顺序） */
const RADIO_CARDS: Record<HomeOnlinePlatform, readonly IRadioCard[]> = {
    // 网易云：私人 FM 更名为「私人漫游」（用户口径），通道不变（personal_fm）
    wy: [
        {
            key: "fm",
            title: "私人漫游",
            description: "按你的口味持续推荐",
            action: { kind: "shuffle", channel: "fm" },
        },
    ],
    // QQ：只保留「猜你喜欢」。原先还有一张「私人 FM」，点进去同样进刷歌，两张语义重复。
    tx: [
        {
            key: "guessYouLike",
            title: "猜你喜欢",
            description: "根据听歌记录猜你想听",
            action: { kind: "shuffle", channel: "guessYouLike" },
        },
    ],
    // 酷狗：卡名也叫「猜你喜欢」（与 QQ 一致）；酷狗没有独立的 guessYouLike 端点，
    // 底层仍走 personal_fm 通道，所以 key / channel 保持 fm。
    kg: [
        {
            key: "fm",
            title: "猜你喜欢",
            description: "按你的口味持续推荐",
            action: { kind: "shuffle", channel: "fm" },
        },
    ],
    // 汽水：只保留「为你推荐」。
    // 2026-12-01 用户口径：移除「探索」卡；「为你推荐」**直接进刷歌模式**（汽水 FM 源），
    // 3 个平台模式与 `feed_modes` 的场景目录已并入刷歌页菜单，不再跳二级页列场景。
    qishui: [
        {
            key: "recommend",
            title: "为你推荐",
            description: "按场景持续推荐",
            action: { kind: "shuffle", channel: "fm" },
        },
    ],
    // 波点：只保留一张「为你推荐」。
    // 2026-12-01 起**直接进刷歌**（波点 `personal_fm` 已实测可用，见文件头证据）；
    // key 用 `fm` 表示「这张卡就是平台 FM 流」，与 wy / kg 同构（封面缓存按
    // `平台+通道` 取首曲图，因此这里的 channel 必须真实反映取歌通道）。
    bodian: [
        {
            key: "fm",
            title: "为你推荐",
            description: "按你的口味持续推荐",
            action: { kind: "shuffle", channel: "fm" },
        },
    ],
};

/**
 * 某个平台「电台」区要展示的入口卡片（纯函数，单测用）。
 *
 * @param platform 在线平台 key
 * @returns 卡片列表（未知平台返回空数组，不拿别家顶替）
 */
export function radioCardsForPlatform(platform: unknown): IRadioCard[] {
    if (typeof platform !== "string") {
        return [];
    }
    const list = (RADIO_CARDS as Record<string, readonly IRadioCard[]>)[platform];
    return list ? list.map((card) => ({ ...card })) : [];
}
