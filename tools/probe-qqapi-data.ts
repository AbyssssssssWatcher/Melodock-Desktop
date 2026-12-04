/**
 * @file tools/probe-qqapi-data.ts
 * @description
 * P0-2b 真机验证：**走真实数据层**（`src/main/qq-api/{client,data}.ts` + `manager`），
 * 起子进程 → 调 6 个未登录可用的能力 → 打印每项返回的第一条 item（脱敏、截断）。
 *
 * 和 `probe-qqapi-routes.mjs` 的区别：那个验证的是「子进程路由本身」，
 * 这个验证的是**我们的归一代码**（`MeloPage` / `MeloSong` / `MeloPlaylist` …）。
 *
 * 用法：`npx tsx tools/probe-qqapi-data.ts`
 */

import qqApiManager from "../src/main/qq-api/manager";
import { qqGet } from "../src/main/qq-api/client";
import { getMeloPlatformData } from "../src/main/qq-api/data";

/** 打印时截断长字符串 */
const clip = (value: unknown, limit = 320): string => {
    const text = JSON.stringify(value);
    if (!text) {
        return String(value);
    }
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

/** 打印一页结果的摘要 + 第一条 item */
function report(label: string, page: { items: unknown[]; hasMore: boolean; nextOffset: number; needLogin?: boolean; error?: string }): void {
    const flags = [
        `items=${page.items.length}`,
        `hasMore=${page.hasMore}`,
        `nextOffset=${page.nextOffset}`,
        ...(page.needLogin ? ["needLogin=true"] : []),
        ...(page.error ? [`error=${page.error}`] : []),
    ].join(" ");
    console.log(`\n### ${label}`);
    console.log(`  ${flags}`);
    if (page.items.length) {
        console.log(`  first=${clip(page.items[0])}`);
    }
}

async function main() {
    const started = await qqApiManager.startIfNeeded();
    if (!started) {
        throw new Error("子进程未启动（看上方日志）");
    }
    console.log(`[probe] baseUrl=${started.baseUrl}`);

    const data = getMeloPlatformData();

    try {
        // 1) 推荐歌单（匿名）
        const playlists = await data.getRecommendPlaylists(1, 3);
        report("推荐歌单 /recommend/playlists", playlists);

        // 2) 榜单列表（匿名）
        const toplists = await data.getToplists();
        report("榜单列表 /recommend/toplists", toplists);
        const topid = toplists.items[0]?.toplists[0]?.id;

        // 3) 榜单详情（匿名）
        const toplistPage = topid ? await data.getToplistDetail(topid, 1, 3) : null;
        if (toplistPage) {
            report(`榜单详情 /recommend/toplist?id=${topid}`, toplistPage);
            console.log(`  toplist=${clip(toplistPage.toplist)}`);
        }

        // 4) 专辑曲目（匿名）：先拿一个真实 albummid
        const newAlbums = await qqGet<{ albums?: { mid?: string }[] }>("/recommend/new-albums", { area: 1, limit: 1 });
        const albumMid = newAlbums.albums?.[0]?.mid ?? "";
        console.log(`\n[probe] albummid=${albumMid}`);
        const albumTracks = await data.getAlbumTracks(albumMid, 1, 3);
        report("专辑曲目 /getAlbumInfo", albumTracks);

        // 5) 公开歌单（匿名）：用推荐歌单里的 tid（公开歌单）
        const publicTid = playlists.items[0]?.id ?? "";
        console.log(`\n[probe] public tid=${publicTid}`);
        const playlistTracks = await data.getPlaylistTracks(publicTid, 1, 3);
        report("公开歌单曲目 /getSongListDetail", playlistTracks);

        // 6) 相似歌曲（匿名链路：song/batch 换 songid 后 → /song/similar 需要登录）
        const songmid = toplistPage?.items[0]?.id ?? "";
        console.log(`\n[probe] songmid=${songmid}`);
        const similar = await data.getSimilarSongs(songmid);
        report("相似歌曲 /song/batch → /song/similar", similar);

        // 附加：8 个需要登录的能力在未登录时的契约（应为空页 + needLogin）
        console.log("\n===== 未登录契约（应全部 needLogin=true）=====");
        report("收藏歌单", await data.getUserPlaylists(1, 5));
        report("收藏专辑", await data.getUserAlbums(1, 5));
        report("每日推荐", await data.getDaily());
        report("私人FM", await data.getPersonalFm(1, 5));
        report("猜你喜欢", await data.getGuessYouLike());
        report("喜欢列表", await data.getLikedSongs(1, 5));
        report("最近播放", await data.getRecentPlay());
    } finally {
        await qqApiManager.stop();
        console.log("\n[probe] ✅ 子进程已停止");
    }
}

main().catch((error) => {
    console.error("[probe][FAILED]", error?.stack ?? error);
    process.exitCode = 1;
});