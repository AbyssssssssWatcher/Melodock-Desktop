/**
 * @file main/folia/favorite-answer.ts
 * @description
 * 把渲染层对「收藏」问题的回答，压成 Folia 页面要的 `{ ok, liked }`。
 *
 * ## 为什么单独一个文件
 *
 * Folia 播放页的 ♥️ 走的是**请求 → 回答**（`/melo/command {name:"favorite"}`），
 * 不像 `toggle` / `next` 那样单向下发：按钮要按结果画实心 / 空心，猜不出来。
 * 而回答的来源有四种情况，映射规则只有一份：
 *
 * | 渲染层回答 | `ok` | `liked` |
 * | --- | --- | --- |
 * | `{ ok: true, liked: true }` | true | true |
 * | `{ ok: true, liked: false }` | true | false |
 * | `{ ok: false, liked: ... }`（写库失败） | false | 原值 |
 * | `null` / 超时 / 非对象 | false | false |
 *
 * 最后一行很关键：没收到回答时不能给 `liked: true`，否则一次失败的收藏会被画成成功。
 * 拆成纯函数是因为这条规则同时被「切换」和「查询状态」两个入口用，且必须能离线测。
 */

/** 渲染层对收藏问题的回答。 */
export type FoliaFavoriteAnswer = {
    /** 宿主真的执行了（false：没在播的歌 / 写库失败 / 没收到回答）。 */
    ok: boolean;
    /** 当前这首歌现在在宿主「我喜欢」里。 */
    liked: boolean;
};

/**
 * 归一化渲染层的回答。
 *
 * @param raw 渲染层交回来的 data（可能是 null、可能是别的形状）
 * @returns Folia 页面直接可用的 `{ ok, liked }`
 */
export function toFavoriteAnswer(raw: unknown): FoliaFavoriteAnswer {
    if (raw === null || raw === undefined || typeof raw !== "object") {
        return { ok: false, liked: false };
    }
    const answer = raw as { ok?: unknown; liked?: unknown };
    return { ok: answer.ok !== false, liked: answer.liked === true };
}