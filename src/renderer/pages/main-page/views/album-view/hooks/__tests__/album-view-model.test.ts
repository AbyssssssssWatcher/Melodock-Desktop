/**
 * @file 专辑页「适配器数据 → 展示模型」映射单测（纯离线）
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/album-view/hooks/__tests__/album-view-model.test.ts`
 *
 * 为什么测这一层而不是渲染整个页面：
 * 1. 适配器的 `getAlbumDetail` 还在并行开发，端到端跑不起来；
 * 2. 页面里唯一「看不出对错」的逻辑就是字段回落 —— 比如适配器失败时回的是
 *    `{ title: "", songs: [] }`，如果映射时直接 `album.title` 就会在页头显示一片空白，
 *    这类问题在浏览器里只会表现为「页面怪怪的」，很难定位。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteAlbum } from "@shared/platform-adapter/main/types";
import {
    buildAlbumViewModel,
    isAlbumPayloadEmpty,
    isAlbumPlatform,
    resolveAlbumBrief,
    FALLBACK_ALBUM_TITLE,
} from "../album-view-model";

/**
 * 造一张「网易云正常专辑」。
 *
 * @param patch 需要覆盖的字段
 * @returns 专辑对象
 */
function makeAlbum(patch: Partial<IRemoteAlbum> = {}): IRemoteAlbum {
    return {
        platform: "wy",
        id: "32311",
        title: "叶惠美",
        artwork: "https://p1.music.126.net/cover.jpg",
        artist: "周杰伦",
        publishDate: "2003-07-31",
        description: "《叶惠美》是周杰伦的第四张录音室专辑。",
        company: "杰威尔音乐",
        songs: [
            {
                platform: "wy",
                id: "185809",
                title: "以父之名",
                artist: "周杰伦",
                duration: 337,
                album: "叶惠美",
                albumId: "32311",
            },
            {
                platform: "wy",
                id: "185811",
                title: "晴天",
                artist: "周杰伦",
                duration: 269,
            },
        ],
        total: 11,
        ...patch,
    };
}

test("正常专辑：字段全部映射到展示模型", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: makeAlbum(),
        brief: null,
    });

    assert.equal(model.platform, "wy");
    assert.equal(model.id, "32311");
    assert.equal(model.title, "叶惠美");
    assert.equal(model.artwork, "https://p1.music.126.net/cover.jpg");
    assert.deepEqual(model.artistNames, ["周杰伦"]);
    assert.equal(model.publishDate, "2003-07-31");
    assert.equal(model.company, "杰威尔音乐");
    assert.equal(model.description, "《叶惠美》是周杰伦的第四张录音室专辑。");
    // 「共 N 首」用实际拿到的曲目数，不是平台声明的 total（11）
    assert.equal(model.songCount, 2);
    assert.equal(model.hasSongs, true);
});

test("正常专辑：曲目可以直接当 IMusic.IMusicItem 喂 MusicList（字段齐全）", () => {
    const album = makeAlbum();
    const model = buildAlbumViewModel({
        platform: "wy",
        id: album.id,
        album,
        brief: null,
    });

    assert.equal(model.songCount, album.songs.length);
    for (const song of album.songs) {
        assert.equal(typeof song.platform, "string");
        assert.equal(typeof song.id, "string");
        assert.equal(typeof song.title, "string");
        assert.equal(typeof song.artist, "string");
    }
});

test("空专辑：适配器兜底值（title='' + songs=[]）走占位标题，且没有曲目", () => {
    const empty: IRemoteAlbum = {
        platform: "tx",
        id: "000Mk1Qo3JdK8a",
        title: "",
        songs: [],
    };

    const model = buildAlbumViewModel({
        platform: "tx",
        id: "000Mk1Qo3JdK8a",
        album: empty,
        brief: null,
    });

    // 不能是空串 —— 页头会变成一条空白，「拿不到」和「加载中」就分不清了
    assert.equal(model.title, FALLBACK_ALBUM_TITLE);
    assert.equal(model.artwork, undefined);
    assert.deepEqual(model.artistNames, []);
    assert.equal(model.publishDate, undefined);
    assert.equal(model.company, undefined);
    assert.equal(model.description, undefined);
    assert.equal(model.songCount, 0);
    assert.equal(model.hasSongs, false);
    // 兜底值就是「完全没拿到」
    assert.equal(isAlbumPayloadEmpty(empty), true);
});

test("空专辑：有兜底信息时优先展示兜底（刷新后仍在的 query）", () => {
    const model = buildAlbumViewModel({
        platform: "tx",
        id: "000Mk1Qo3JdK8a",
        album: { platform: "tx", id: "000Mk1Qo3JdK8a", title: "", songs: [] },
        brief: { title: "范特西", artwork: "https://y.gtimg.cn/cover.jpg" },
    });

    assert.equal(model.title, "范特西");
    assert.equal(model.artwork, "https://y.gtimg.cn/cover.jpg");
    assert.equal(model.songCount, 0);
});

test("album 还没回来（null）：只用兜底信息，缺失字段不渲染", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: null,
        brief: { title: "叶惠美" },
    });

    assert.equal(model.title, "叶惠美");
    assert.equal(model.artwork, undefined);
    assert.deepEqual(model.artistNames, []);
    assert.equal(model.songCount, 0);
    assert.equal(model.hasSongs, false);
    assert.equal(isAlbumPayloadEmpty(null), true);
});

test("publishDate 缺失：不显示发行日期，其余字段照常", () => {
    const model = buildAlbumViewModel({
        platform: "kw",
        id: "12345",
        album: makeAlbum({
            platform: "kw",
            id: "12345",
            publishDate: undefined,
            company: undefined,
        }),
        brief: null,
    });

    assert.equal(model.publishDate, undefined);
    assert.equal(model.company, undefined);
    assert.equal(model.title, "叶惠美");
    assert.equal(model.songCount, 2);
});

test("publishDate 是空串 / 纯空白：同样视为缺失（不能渲染成「发行日期： 」）", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: makeAlbum({ publishDate: "   ", company: "" }),
        brief: null,
    });

    assert.equal(model.publishDate, undefined);
    assert.equal(model.company, undefined);
});

test("artist 多人：按 ' / ' 拆成数组，顺序保留", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: makeAlbum({ artist: "周杰伦 / 杨瑞代" }),
        brief: null,
    });

    assert.deepEqual(model.artistNames, ["周杰伦", "杨瑞代"]);
});

test("artist 多人：混合分隔符（'、' / '&' / 'feat.'）也能拆干净", () => {
    const model = buildAlbumViewModel({
        platform: "tx",
        id: "000Mk1Qo3JdK8a",
        album: makeAlbum({
            platform: "tx",
            artist: "林俊杰、五月天 & 陈奕迅 feat. 阿信",
        }),
        brief: null,
    });

    assert.deepEqual(model.artistNames, ["林俊杰", "五月天", "陈奕迅", "阿信"]);
});

test("artist 缺失：数组为空（页头不渲染歌手那一行）", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: makeAlbum({ artist: undefined }),
        brief: null,
    });

    assert.deepEqual(model.artistNames, []);
});

test("artist 取值优先级：接口 > 兜底", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: makeAlbum({ artist: "周杰伦" }),
        brief: { title: "叶惠美", artist: "别人的名字" },
    });

    assert.deepEqual(model.artistNames, ["周杰伦"]);
});

test("字段优先级：接口有值就绝不回落到兜底", () => {
    const model = buildAlbumViewModel({
        platform: "wy",
        id: "32311",
        album: makeAlbum(),
        brief: { title: "兜底标题", artwork: "https://fallback/cover.jpg" },
    });

    assert.equal(model.title, "叶惠美");
    assert.equal(model.artwork, "https://p1.music.126.net/cover.jpg");
});

test("isAlbumPayloadEmpty：有标题没曲目 / 有曲目没标题都不算「完全空」", () => {
    assert.equal(
        isAlbumPayloadEmpty(makeAlbum({ songs: [] })),
        false,
        "有元信息，页面仍要能画出页头",
    );
    assert.equal(
        isAlbumPayloadEmpty(makeAlbum({ title: "" })),
        false,
        "有曲目就能播，标题可以靠兜底补",
    );
    assert.equal(isAlbumPayloadEmpty(undefined), true);
});

test("isAlbumPlatform：只认 RESOLVABLE_PLATFORMS 里的 key", () => {
    for (const platform of ["wy", "tx", "kg", "kw", "qishui"]) {
        assert.equal(isAlbumPlatform(platform), true, `${platform} 应该被接受`);
    }
    for (const platform of ["", "local", "mg", "unknown", undefined, null]) {
        assert.equal(isAlbumPlatform(platform), false, `${platform} 应该被拒绝`);
    }
});

test("resolveAlbumBrief：query 优先于 history.state", () => {
    const brief = resolveAlbumBrief(
        { title: "来自query", artwork: "https://q/cover.jpg" },
        { title: "来自state", artwork: "https://s/cover.jpg" },
    );

    assert.equal(brief.title, "来自query");
    assert.equal(brief.artwork, "https://q/cover.jpg");
});

test("resolveAlbumBrief：query 缺字段时逐项回落到 state", () => {
    const brief = resolveAlbumBrief(
        { title: "  ", artwork: null },
        { title: "来自state", artwork: "https://s/cover.jpg" },
    );

    assert.equal(brief.title, "来自state");
    assert.equal(brief.artwork, "https://s/cover.jpg");
});

test("resolveAlbumBrief：两边都没有时全部 undefined（页面用占位标题）", () => {
    const brief = resolveAlbumBrief(null, null);

    assert.deepEqual(brief, {
        title: undefined,
        artwork: undefined,
        artist: undefined,
    });
});
