/**
 * 探针 3（真实桥，不是直接调包）：
 * 走宿主真实的波点桥 `createBodianBridge`（含白名单 / 登录态判定 / 设备 id / 包内 https 传输）
 * 调 `personal_fm`，即 `GET /api/service/music/recommendList`。
 * 运行：npx tsx tools/probe-bodian-personal-fm.ts（cwd = mf-desktop）
 *
 * 2026-12-01 实测结果（未登录、随机设备 id）：
 *   bridgeStatus = { available:true, authenticated:false, error:null }
 *   ok = true，data = { musicList: [...] } 共 6 首，字段含 id/songName/artist/album/albumPic120/duration
 *   同一实例连读两批各 6 首、id 零重叠 → 真正的「无限流」，不是固定列表。
 * 这就是首页「为你推荐」卡改为直进刷歌的依据（见 core/home-feed/radio-cards.ts 文件头）。
 */
import { randomBytes } from "node:crypto";

import { createBodianBridge } from "../src/main/remote-api/bodian-bridge";
import type { IBridgeSessionCache } from "../src/main/remote-api/session-cache";

const deviceId = randomBytes(16).toString("hex");

/** 未登录镜像（`personal_fm` 不在 auth-required 表里，应当照常放行） */
const sessions: IBridgeSessionCache<{ uid: string; token: string }> = {
    deviceId,
    revision: 0,
    get: () => null,
    set: () => undefined,
    clear: () => undefined,
    replace: () => undefined,
};

const logger = {
    info: () => undefined,
    warn: (message: string) => console.log("[warn]", message),
    error: (message: string) => console.log("[error]", message),
};

(async () => {
    const bridge = createBodianBridge({
        sessions,
        // 不给 requestFactory → 用包内默认的 node:https 传输（与宿主未注入时一致）
        requestFactory: undefined as never,
        logger,
    });

    const status = bridge.status();
    const result = await bridge.request<Record<string, unknown>>("personal_fm", {});
    const data = result.ok ? result.data : null;
    const list = data && Array.isArray(data.musicList) ? data.musicList : [];

    console.log(
        JSON.stringify(
            {
                bridgeStatus: status,
                ok: result.ok,
                error: result.ok ? null : result.error,
                dataKeys: data ? Object.keys(data) : null,
                musicListLength: list.length,
                songs: list.slice(0, 3).map((row) => {
                    const item = row as Record<string, unknown>;
                    return {
                        id: item.id,
                        songName: item.songName,
                        artist: item.artist,
                        album: item.album,
                        duration: item.duration,
                        hasCover: Boolean(item.albumPic120 || item.albumPic),
                    };
                }),
            },
            null,
            2,
        ),
    );
})();