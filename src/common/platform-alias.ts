/**
 * @file common/platform-alias.ts
 * @description
 * 平台 key 别名归一（**纯函数**，主进程与渲染层共用）。
 *
 * ## 为什么需要它
 * 落雪音源脚本声明的源 key 与 MeloDock 自己使用的逻辑平台 key 并不总是同一个字面量：
 * 实测「墨渊 / 星海」等脚本把汽水音乐声明成 `qs`，而歌单解析与数据库主键用的是
 * `qishui`（`RESOLVABLE_PLATFORMS`）。运行时按 `sourceKey === platform` 精确匹配，
 * 于是汽水歌永远匹配不到自己的源，报 `平台 qishui 下没有启用中且支持 musicUrl 的音源`。
 *
 * ## 归一规则（**只认已知官方别名，绝不猜测**）
 * | 脚本 key | 逻辑平台 |
 * | --- | --- |
 * | `qs` | `qishui` |
 * | `netease` | `wy` |
 * | `qq` | `tx` |
 * | `kugou` | `kg` |
 * | `kuwo` | `kw` |
 * | `migu` | `mg` |
 *
 * - 查表前先做 `trim().toLowerCase()`，所以 `" QS "` 也会归一到 `qishui`；
 * - 白名单**之外**的 key 不做任何映射：返回归一后的值（小写去空白）。对已经规范的
 *   自定义平台 key（如 `bodian` / `mycustom`）而言就是原值，不会把自定义平台
 *   误并到某个官方平台（风险：错映射会让完全不相干的源被当成同一平台）；
 * - 空串返回空串（调用方据此判定「没有平台」）。
 *
 * ## 使用边界（重要）
 * 归一值只用于**平台匹配**（`resolveByPlatform` / 探测候选 / 编排层平台归属）。
 * 源的 `sourceId = ${scriptId}::${sourceKey}` 与脚本 `callMusicUrl(sourceKey, …)`
 * 仍使用脚本声明的**原始 key**（脚本内部按自己的 key 路由），因此历史
 * `manualOrder` / 统计 key 不会迁移、不会失效。
 */

/**
 * 已知官方别名表（唯一真源）。
 *
 * 只允许平台官方英文名 / 常用缩写之间的等价关系，禁止加入「看起来像」的猜测。
 */
export const PLATFORM_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
    qs: "qishui",
    netease: "wy",
    qq: "tx",
    kugou: "kg",
    kuwo: "kw",
    migu: "mg",
});

/**
 * 把平台 key 归一成 MeloDock 的逻辑平台 key。
 *
 * @param raw 原始平台 key（脚本声明的 sourceKey / 歌曲 platform）
 * @returns 归一后的平台 key；未知 key 返回 `trim().toLowerCase()` 后的原值，空串仍为空串
 */
export function canonicalPlatformKey(raw: string): string {
    const key = String(raw ?? "")
        .trim()
        .toLowerCase();
    return PLATFORM_KEY_ALIASES[key] ?? key;
}