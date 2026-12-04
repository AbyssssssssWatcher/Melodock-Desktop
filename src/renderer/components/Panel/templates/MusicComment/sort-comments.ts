/**
 * @file Panel/templates/MusicComment/sort-comments.ts
 * @description
 * 评论页内排序（纯函数，可单测）。
 *
 * ## 为什么在渲染层排序
 *
 * 三家平台的排序能力并不一致（实测 2026-11）：
 * - `tx`：**真排序**（`hot` → 热评池按点赞降序；`time` → 最新，时间倒序）；
 * - `wy`：评论接口的 `sortType` 参数**完全无效**（1/2/3 返回同一份数据）；
 * - `kw`：老 CGI 没有排序参数。
 *
 * 如果只依赖平台，用户切到「最热」后看到的是「推荐顺序」，切到「最新」看到
 * 的还是同一份列表 —— 切换按钮等于装饰。所以统一在这里按所选列重排**每一页**：
 * `tx` 的顺序本来就对，重排是幂等的；`wy` / `kw` 则由这里补齐排序语义。
 *
 * ⚠️ 这是**页内**排序，不是全局排序：翻到第 2 页时新到的评论排在第 1 页之后
 * （否则已加载的列表会整体跳动）。平台按点赞给不出全局分页的情况下，
 * 这已经是能做到的最接近的语义。
 */
import type { CommentSort, IRemoteComment } from "@shared/platform-adapter/main/types";

/**
 * 按所选口径排序一页评论。
 *
 * - `hot`：点赞数降序（缺 `like` 视为 0）
 * - `time`：时间降序（缺 `createAt` 视为 0，即最旧）
 *
 * 不修改入参（`slice()` 后再排）：调用方会把结果直接塞进 state，
 * 原地排序会让上一次的数组也被改动。
 *
 * @param comments 一页评论
 * @param sort 排序口径
 * @returns 排好序的新数组
 */
export function sortComments(
    comments: readonly IRemoteComment[],
    sort: CommentSort,
): IRemoteComment[] {
    const list = comments.slice();
    if (sort === "time") {
        list.sort((a, b) => (b.createAt ?? 0) - (a.createAt ?? 0));
    } else {
        list.sort((a, b) => (b.like ?? 0) - (a.like ?? 0));
    }
    return list;
}
