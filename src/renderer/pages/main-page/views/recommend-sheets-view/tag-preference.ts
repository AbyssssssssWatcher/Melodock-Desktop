/**
 * @file 歌单漫游：分类选择的纯逻辑（零依赖，可在 Node 里直接单测）
 *
 * 为什么单独成文件：`index.tsx` 会连带 import `@shared/platform-adapter/renderer`
 * （依赖 `window`），Node 里加载不了，单测只能测镜像品。把这些判定挪出来后，
 * 测试跑的就是生产代码本身。
 *
 * @module
 */

import type { ISheetTagGroup } from "@shared/platform-adapter/main/types";

/**
 * 自动选默认分类时的**名字优先级**（用平台自己给的分类名匹配，不是写死 id）。
 *
 * 为什么不是简单的「第一组第一项」：酷我第一组（专区）前 12 个标签都是空的，
 * 直接取第一项会让首屏空白。这几个名字在两家的分类体系里都是「大而全」的入口，
 * 命中任何一个都比盲取第一项稳；一个都没命中的平台仍回落到「第一组第一项」。
 */
export const DEFAULT_TAG_NAMES = ["全部", "推荐", "热门", "流行", "华语", "最新", "精选"];

/** 取分组里的第一个标签 id（没有标签的平台回空串） */
export function firstTagId(groups: ISheetTagGroup[]): string {
    for (const group of groups) {
        const [first] = group.tags;
        if (first) {
            return first.id;
        }
    }
    return "";
}

/** 标签总数（用于判断「只有一个伪标签，标签行没必要渲染」） */
export function countTags(groups: ISheetTagGroup[]): number {
    return groups.reduce((count, group) => count + group.tags.length, 0);
}

/**
 * 把分组拍平成一条标签 id 序列（顺延用的遍历顺序，组内保持平台给的顺序）。
 *
 * 会按 id 去重：同一标签理论上可能出现在多个分组里，重复会白跑一次请求。
 *
 * @param groups 分类分组
 * @returns 标签 id 序列
 */
export function flattenTagIds(groups: ISheetTagGroup[]): string[] {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const group of groups) {
        for (const tag of group.tags) {
            if (seen.has(tag.id)) {
                continue;
            }
            seen.add(tag.id);
            ids.push(tag.id);
        }
    }
    return ids;
}

/**
 * 平台初始化时自动挑一个默认分类。
 *
 * 先按 `DEFAULT_TAG_NAMES` 的名字优先级找（详见该常量的注释），
 * 一个都命不中才回落到「第一组第一项」——对 wy / tx 这两个平台，
 * 两条路的结果是同一个标签（它们的第一项就叫「全部」），所以只是给 kw 兜底。
 *
 * @param groups 分类分组
 * @returns 默认标签 id（没有标签时为空串）
 */
export function pickDefaultTagId(groups: ISheetTagGroup[]): string {
    for (const wanted of DEFAULT_TAG_NAMES) {
        for (const group of groups) {
            for (const tag of group.tags) {
                if (tag.name === wanted) {
                    return tag.id;
                }
            }
        }
    }
    return firstTagId(groups);
}

/**
 * 决定该选中哪个标签。
 *
 * 优先保留 `preferred`（刷新时留在原分类），但**必须在新分组里仍然存在**——
 * 平台改分类结构后旧标签会失效，这时候回落到自动挑选的默认分类。
 *
 * @param groups 平台返回的分类分组
 * @param preferred 期望保留的标签 id
 * @returns 最终选中的标签 id
 */
export function resolveTagId(groups: ISheetTagGroup[], preferred: string): string {
    if (preferred) {
        for (const group of groups) {
            for (const tag of group.tags) {
                if (tag.id === preferred) {
                    return tag.id;
                }
            }
        }
    }
    return pickDefaultTagId(groups);
}
