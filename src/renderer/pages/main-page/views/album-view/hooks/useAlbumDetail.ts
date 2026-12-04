/**
 * @file useAlbumDetail.ts
 * @description
 * 专辑详情数据源：`/main/album/:platform/:id` 的唯一取数入口。
 *
 * ## 为什么不再走插件
 *
 * 改造前这里是 `PluginManager.callPluginDelegateMethod(albumItem, "getAlbumInfo")`，
 * 但那套是**落雪音源脚本**时代的协议：脚本作者只需要提供「取播放地址」，
 * `getAlbumInfo` 基本没人实现 —— 于是专辑页永远空白，而且「空白」和「网络失败」
 * 长得一模一样（都是空列表），连排查方向都没有。
 *
 * 现在统一走平台适配器 `PlatformAdapter.getAlbumDetail(platform, albumId)`：
 * 歌词 / 歌单 / 榜单 / 歌手 / 专辑是同一套 `adapters/*` 实现，行为一致、可单测。
 *
 * ## 契约要点（决定了这里的写法）
 *
 * 1. **失败不抛错**：适配器返回 `{ platform, id, title: "", songs: [] }` 兜底值。
 *    所以「拿不到」只能靠 `songs.length === 0` 判断（元信息缺失再看 `isAlbumPayloadEmpty`）；
 * 2. 请求过程仍然可能抛（preload 桥没装、主进程 IPC 挂掉），这里 `try/catch` 兜住
 *    并 `console.warn` 出平台与 id —— 页面只显示一句人话，细节留给控制台；
 * 3. `platform` / `albumId` 一变就**整体重置**：宁可先闪一下 Loading，
 *    也不能让上一张专辑的曲目停留在新专辑的标题下面。
 *
 * ## 卸载安全
 * 请求是异步的，用户完全可能点进去又立刻退出。`aliveRef` + 竞态序号 `seqRef`
 * 保证「晚到的响应」既不 `setState`、也不会覆盖更新的那次请求结果。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type {
    IRemoteAlbum,
    IRemoteSong,
} from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import { isAlbumPlatform } from "./album-view-model";

/** hook 的返回值（页面按名字解构，顺序无关） */
export interface IAlbumDetailResult {
    /** 列表请求状态，直接喂 `MusicList` 的 `state` */
    state: RequestStateCode;
    /** 适配器返回的专辑（还没拿到 / 没拿到时为 `null`） */
    album: IRemoteAlbum | null;
    /**
     * 曲目。
     *
     * `IRemoteSong extends IMusic.IMusicItem`，所以**不需要任何转换**就能喂给
     * `<MusicList musicList={...}>`。单独返回一份是为了让调用方少解一层
     * `album.songs`（它可能为 `undefined`，`MusicList` 不接受）。
     */
    songs: IRemoteSong[];
    /** 重新拉取（失败态的重试按钮用它） */
    retry: () => void;
}

/**
 * 拉取并持有专辑详情。
 *
 * @param platform 路由里的平台 key（**原文**，可能是非法值，内部会校验）
 * @param albumId 路由里的专辑 id（原文）
 * @returns 请求状态 / 专辑 / 曲目 / 重试函数
 */
export default function useAlbumDetail(
    platform: string,
    albumId: string,
): IAlbumDetailResult {
    const [state, setState] = useState<RequestStateCode>(
        RequestStateCode.PENDING_FIRST_PAGE,
    );
    const [album, setAlbum] = useState<IRemoteAlbum | null>(null);
    const [songs, setSongs] = useState<IRemoteSong[]>([]);

    /** 组件是否还活着：卸载后到达的响应不许再 `setState` */
    const aliveRef = useRef(true);
    /**
     * 竞态序号。
     *
     * 每次发起请求 `+1`；响应回来时序号对不上说明「期间又发过新的请求
     * （重试 / 换专辑）」，这批数据属于旧视图，直接丢弃。
     * 没有它就会出现「点重试 → 第一次的慢响应后到 → 把第二次的结果盖掉」。
     */
    const seqRef = useRef(0);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    const load = useCallback(async () => {
        const seq = (seqRef.current += 1);

        // 1. 路由参数非法：不发请求，直接进失败态（页面会给出「地址不完整」文案）
        if (!isAlbumPlatform(platform) || !albumId) {
            setAlbum(null);
            setSongs([]);
            setState(RequestStateCode.ERROR);
            return;
        }

        // 2. 换专辑 / 重试：先清空上一份数据，避免新旧混排
        setAlbum(null);
        setSongs([]);
        setState(RequestStateCode.PENDING_FIRST_PAGE);

        let result: IRemoteAlbum | null = null;
        try {
            result = await PlatformAdapter.getAlbumDetail(platform, albumId);
        } catch (requestError) {
            // 适配器自己会把接口错误吞成空结果，能抛到这里的只有桥断了 / IPC 挂了
            console.warn(
                `[album-view] 拉取专辑失败（platform=${platform} albumId=${albumId}）`,
                requestError,
            );
            result = null;
        }

        if (seq !== seqRef.current || !aliveRef.current) {
            return;
        }

        // 3. 防御：`songs` 理论上一定存在，但这是跨进程数据
        const nextSongs: IRemoteSong[] = Array.isArray(result?.songs)
            ? result.songs
            : [];

        setAlbum(result);
        setSongs(nextSongs);
        /**
         * 用「有没有曲目」而不是「有没有抛错」判定状态：
         * 适配器失败回的是空歌单（不抛错），空歌单在 `MusicList` 里也展示不出东西。
         * 标成 `ERROR` 页面才会给出「重试」入口 —— 专辑拉不到时用户至少能再试一次。
         */
        setState(
            nextSongs.length > 0
                ? RequestStateCode.FINISHED
                : RequestStateCode.ERROR,
        );
    }, [platform, albumId]);

    // platform / albumId 变化时 `load` 的身份会变 → 自动重新拉取，等价于「重置」
    useEffect(() => {
        void load();
    }, [load]);

    return {
        state,
        album,
        songs,
        retry: load,
    };
}
