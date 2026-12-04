/**
 * 假的 Subsonic 服务器：验证「把 MeloDock 伪装成音乐服务器」时 Folia 书库页能否正常显示与播放。
 * 只实现 Folia 的 navidromeApi 真正会调的那几个端点。
 */
const http = require("http");

const PORT = Number(process.env.PORT || 9864);

const ALBUMS = [
    {
        id: "al-1",
        name: "深夜电台",
        artist: "测试歌手 A",
        artistId: "ar-1",
        coverArt: "al-1",
        songCount: 3,
        duration: 600,
        created: "2026-01-01T00:00:00.000Z",
        year: 2026,
        genre: "Pop",
    },
    {
        id: "al-2",
        name: "清晨散步",
        artist: "测试歌手 B",
        artistId: "ar-2",
        coverArt: "al-2",
        songCount: 3,
        duration: 540,
        created: "2026-02-01T00:00:00.000Z",
        year: 2026,
        genre: "Folk",
    },
];

const SONGS = [
    ["s-1", "al-1", "再遥远的距离", "测试歌手 A", "ar-1", 1, 253],
    ["s-2", "al-1", "就算回到从前", "测试歌手 A", "ar-1", 2, 201],
    ["s-3", "al-1", "遇见另一个你", "测试歌手 A", "ar-1", 3, 187],
    ["s-4", "al-2", "沾着咖啡污渍", "测试歌手 B", "ar-2", 1, 214],
    ["s-5", "al-2", "旧唱片", "测试歌手 B", "ar-2", 2, 176],
    ["s-6", "al-2", "午后的风", "测试歌手 B", "ar-2", 3, 198],
].map(([id, albumId, title, artist, artistId, track, duration]) => {
    const album = ALBUMS.find((item) => item.id === albumId);
    return {
        id,
        parent: albumId,
        isDir: false,
        title,
        album: album.name,
        artist,
        track,
        year: album.year,
        genre: album.genre,
        coverArt: albumId,
        size: 8_000_000,
        contentType: "audio/mpeg",
        suffix: "mp3",
        duration,
        bitRate: 320,
        path: `${artist}/${album.name}/${title}.mp3`,
        albumId,
        artistId,
        type: "music",
        created: "2026-01-01T00:00:00.000Z",
    };
});

const ARTISTS = [
    { id: "ar-1", name: "测试歌手 A", albumCount: 1, coverArt: "al-1", artistImageUrl: "" },
    { id: "ar-2", name: "测试歌手 B", albumCount: 1, coverArt: "al-2", artistImageUrl: "" },
];

const PLAYLISTS = [
    {
        id: "pl-1",
        name: "我的歌单",
        comment: "from MeloDock",
        owner: "melo",
        songCount: 4,
        duration: 900,
        created: "2026-01-01T00:00:00.000Z",
        changed: "2026-01-01T00:00:00.000Z",
    },
];

const ok = (payload) => ({
    "subsonic-response": {
        status: "ok",
        version: "1.16.1",
        type: "navidrome",
        serverVersion: "0.50.0",
        ...payload,
    },
});

/** 生成一段 8 秒静音 WAV（44.1k / 单声道 / 16bit），够播放器加载与计时 */
const silentWav = (() => {
    const sampleRate = 44100;
    const seconds = 8;
    const dataSize = sampleRate * seconds * 2;
    const buffer = Buffer.alloc(44 + dataSize);
    buffer.write("RIFF", 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write("WAVE", 8);
    buffer.write("fmt ", 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write("data", 36);
    buffer.writeUInt32LE(dataSize, 40);
    return buffer;
})();

const routes = {
    ping: () => ok({}),
    getOpenSubsonicExtensions: () => ok({ openSubsonicExtensions: [] }),
    getUser: () => ok({ user: { username: "melo", email: "", scrobblingEnabled: true, adminRole: true } }),
    getMusicFolders: () => ok({ musicFolders: { musicFolder: [{ id: 1, name: "MeloDock" }] } }),
    getLicense: () => ok({ license: { valid: true } }),
    getAlbumList2: (query) => {
        const size = Number(query.get("size") || 50);
        return ok({ albumList2: { album: ALBUMS.slice(0, size) } });
    },
    getAlbum: (query) => {
        const id = query.get("id");
        const album = ALBUMS.find((item) => item.id === id) || ALBUMS[0];
        return ok({ album: { ...album, song: SONGS.filter((song) => song.albumId === album.id) } });
    },
    getArtists: () => ok({
        artists: {
            ignoredArticles: "The El La Los Las Le Les",
            index: [{ name: "测", artist: ARTISTS }],
        },
    }),
    getArtist: (query) => {
        const artist = ARTISTS.find((item) => item.id === query.get("id")) || ARTISTS[0];
        return ok({
            artist: {
                ...artist,
                album: ALBUMS.filter((album) => album.artistId === artist.id),
            },
        });
    },
    getPlaylists: () => ok({ playlists: { playlist: PLAYLISTS } }),
    getPlaylist: (query) => {
        const playlist = PLAYLISTS.find((item) => item.id === query.get("id")) || PLAYLISTS[0];
        return ok({ playlist: { ...playlist, entry: SONGS.slice(0, 4) } });
    },
    search3: (query) => {
        const term = (query.get("query") || "").toLowerCase();
        const match = (text) => !term || String(text).toLowerCase().includes(term);
        return ok({
            searchResult3: {
                artist: ARTISTS.filter((item) => match(item.name)),
                album: ALBUMS.filter((item) => match(item.name) || match(item.artist)),
                song: SONGS.filter((item) => match(item.title) || match(item.artist)),
            },
        });
    },
    getSong: (query) => ok({ song: SONGS.find((item) => item.id === query.get("id")) || SONGS[0] }),
    getRandomSongs: () => ok({ randomSongs: { song: SONGS } }),
    getStarred2: () => ok({ starred2: { artist: [], album: [], song: [] } }),
    star: () => ok({}),
    unstar: () => ok({}),
    scrobble: () => ok({}),
    getLyrics: () => ok({ lyrics: { artist: "测试歌手 A", title: "再遥远的距离", value: "再遥远的距离\n就算回到从前" } }),
    getLyricsBySongId: () => ok({
        lyricsList: {
            structuredLyrics: [{
                displayArtist: "测试歌手 A",
                displayTitle: "再遥远的距离",
                lang: "zh",
                synced: true,
                line: [
                    { start: 0, value: "再遥远的距离" },
                    { start: 6000, value: "就算回到从前的时间" },
                    { start: 12000, value: "遇见另一个你" },
                ],
            }],
        },
    }),
};

http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    // 允许 file:// 页面（origin=null）跨域读
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
    }

    const path = url.pathname.replace(/^\/rest\//, "").replace(/\.view$/, "");
    if (path === "stream") {
        res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": silentWav.length });
        res.end(silentWav);
        return;
    }
    if (path === "getCoverArt") {
        // 1x1 深色 png，够 UI 用
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            "base64",
        );
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(png);
        return;
    }

    const handler = routes[path];
    if (!handler) {
        console.log("[subsonic] unhandled:", path, url.search);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(ok({})));
        return;
    }

    const payload = handler(url.searchParams);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
    if (path !== "scrobble") console.log("[subsonic]", path);
}).listen(PORT, "127.0.0.1", () => {
    console.log(`[subsonic] fake server on http://127.0.0.1:${PORT}`);
});
