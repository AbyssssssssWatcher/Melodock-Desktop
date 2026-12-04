/**
 * @file pages/main-page/views/shuffle-view/more-menu.tsx
 * @description
 * 刷歌页功能行的**「更多」按钮 + 弹出菜单**。
 *
 * ```
 * 功能行： [喜欢] [不喜欢] [评论] [队列] [音量] [更多]   ← 第 6 格
 *                                        └─ 点击弹出：
 *                                            添加到歌单
 *                                            查看歌手
 *                                            查看专辑
 *                                            下载
 *                                            Folia舞台模式
 * ```
 *
 * ## 菜单项全部复用现成能力
 *
 * 这个组件**只负责触发**，不重写任何业务：
 *
 * | 菜单项 | 复用的东西 |
 * | --- | --- |
 * | 添加到歌单 | `showModal("AddMusicToSheet", …)`（`components/Modal/templates`） |
 * | 查看歌手 | `core/artist` 的 `resolveArtist` / `buildArtistPath`（全站「点歌手名」唯一入口） |
 * | 查看专辑 | `core/artist` 的 `buildAlbumPath` |
 * | 下载 | `core/downloader` 的 `startDownload`（自带去重与本地音乐过滤） |
 * | Folia舞台模式 | `core/folia/mode` 的 `enterFoliaMode` + `core/shuffle-window` 的窗口还原 |
 *
 * 不在这里重新实现「按名字搜歌手」「拼路由」「塞下载队列」—— 那些逻辑各自有
 * 缓存、并发闸门和平台白名单，抄一遍必然与全站其它入口的行为分叉。
 *
 * ## 为什么遮罩 / 菜单用 `position: fixed`
 *
 * 坐标是**画布坐标**（640 × 960 图纸），而 `.shuffle-view` 上有
 * `container-type: size` —— 它带了 `contain: layout`，于是成为**所有 fixed 后代**
 * 的包含块（见 `index.scss` 根节点注释）。所以 `position: fixed` 在这里正好
 * 等于「相对画布定位」，不受窗口大小影响，也不受中间那层
 * `.shuffle-view--actions`（`position: absolute`）影响。
 *
 * 写成 `absolute` 反而会踩坑：如果这个组件被挂进 `.shuffle-view--actions`（它的
 * 自然位置就是那一行），absolute 会以**功能行**为包含块 —— 菜单会整体偏
 * x+32 / y+96，落在封面中间。fixed 对两种挂法都成立，所以统一用 fixed。
 *
 * ⚠️ 只有一点要注意：`z-index` 会被中间层的层叠上下文夹住。推荐把组件挂成
 * `.shuffle-view` 的**直接子元素**（紧跟在 `.shuffle-view--actions` 的 `</div>`
 * 之后），这样遮罩 40 / 菜单 41 直接和页面其它层竞争，不会被功能行的
 * `z-index: 3` 夹住 —— 夹住之后播控竖列（z-index 3、DOM 在后）会盖在菜单右下角上。
 *
 * ## 触发按钮为什么要自己定位
 *
 * 组件是「按钮 + 菜单」的一体件，挂载点在功能行**之外**（`<ShuffleMoreButton>`
 * 作为 `.shuffle-view--actions` 的兄弟节点），所以按钮的位置得由这里给出：
 * 第 6 格左沿 = 32（行左沿）+ 5 × (82 + 10) = **492**；
 * 行底 = 96。两个值都是从 `index.scss` 的 `.shuffle-view--actions` 几何表算出来的，
 * 改那边任何一个数字都要同步 `more-menu.scss`。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import SvgAsset from "@renderer/components/SvgAsset";
import { showModal } from "@renderer/components/Modal";
import Downloader from "@renderer/core/downloader";
import {
    buildAlbumPath,
    buildArtistPath,
    resolveArtist,
    splitArtistDisplayNames,
} from "@renderer/core/artist";
import { localPluginName } from "@/common/constant";
import { enterFoliaMode } from "@renderer/core/folia/mode";
import { requestExitShuffleWindow } from "@renderer/core/shuffle-window";
import "./more-menu.scss";

export interface IShuffleMoreButtonProps {
    /** 当前歌曲；`null` 时按钮禁用、不渲染菜单 */
    music: IMusic.IMusicItem | null;
}

/**
 * 有 `getAlbumDetail` 实现的平台。
 *
 * ⚠️ **不能**用 `core/artist` 那边的 `isSheetPlatform` / 平台白名单：歌手搜索支持
 * `kg`（酷狗）和 `qishui`，而专辑详情适配器只实现了 `wy` / `tx` / `kw` 三家
 * （见 `components/MusicList/index.tsx` 的 `ALBUM_DETAIL_PLATFORMS`）。
 * 用宽的那个白名单会造出「点了没反应」的死按钮 —— 正是 `AlbumCell` 注释里
 * 反复强调的那类 bug。
 */
const ALBUM_DETAIL_PLATFORMS: readonly string[] = ["wy", "tx", "kw"];

/**
 * 「更多」按钮 + 弹出菜单。
 *
 * @param props 当前歌曲（可为 `null`）
 */
export default function ShuffleMoreButton(
    props: IShuffleMoreButtonProps,
): JSX.Element {
    const { music } = props;
    const navigate = useNavigate();

    /** 菜单是否展开 */
    const [open, setOpen] = useState(false);

    /**
     * 「查看歌手」正在解析（防连点）。
     *
     * `resolveArtist` 要搜 2 ~ 3 个平台，几百毫秒起步；在这期间用户很容易再点两下，
     * 结果就是并发几组搜索请求 + 连跳好几次路由。用 ref 而不是 state：
     * 它不影响渲染，写 state 只会白渲染一次。
     */
    const busyRef = useRef(false);

    /** 菜单真的可见：`true` 才渲染遮罩与菜单 */
    const menuVisible = open && Boolean(music);

    /**
     * 换歌 / 歌被清空时收起菜单。
     *
     * 只依赖「有没有歌」，不依赖具体哪首：切歌时把菜单留在原地是**对的**
     * （用户可能就是边翻歌边准备下歌），但 `music` 变成 `null` 时菜单里的动作
     * 全部失去对象，必须关掉。
     */
    useEffect(() => {
        if (!music && open) {
            setOpen(false);
        }
    }, [music, open]);

    /** 关菜单（遮罩点击 / 任意动作前置） */
    const close = useCallback(() => {
        setOpen(false);
    }, []);

    /* ── 可用性判定 ───────────────────────────────────── */

    /**
     * 专辑名 / 专辑 id 都可能是 `undefined`：`IMusicItem` 有索引签名，
     * `albumId` 在类型上是 `any`（本地音乐、`.mdc` 缓存歌曲、第三方插件源都没有）。
     * 所以必须先 `typeof === "string"` 收窄再 `trim()` —— 直接 `music.albumId.trim()`
     * 会在这些行上抛错（写法同 `components/MusicList/index.tsx` 的 `AlbumCell`）。
     */
    const rawAlbumId: unknown = music ? music.albumId : undefined;
    const albumId = typeof rawAlbumId === "string" ? rawAlbumId.trim() : "";
    const albumTitle = music?.album?.trim() ?? "";
    const canOpenAlbum = Boolean(
        music &&
            albumTitle &&
            albumId &&
            ALBUM_DETAIL_PLATFORMS.includes(music.platform),
    );

    /**
     * 下载：已下载的、以及本地音乐都不可用。
     *
     * 与 `Downloader.startDownload` 内部的过滤条件**完全一致**
     * （`!isDownloaded(it) && it.platform !== localPluginName`）——
     * 不一致的话，用户点下去会「什么也没发生」（那边静默过滤），
     * 却看不到按钮为什么是亮的。
     */
    const downloaded = music ? Downloader.isDownloaded(music) : false;
    const canDownload = Boolean(music) && !downloaded && music?.platform !== localPluginName;

    /* ── 四个动作 ─────────────────────────────────────── */

    /** 添加到歌单：直接把这首歌喂给现成的弹窗 */
    const handleAddToSheet = useCallback(() => {
        if (!music) {
            return;
        }
        setOpen(false);
        showModal("AddMusicToSheet", { musicItems: [music] });
    }, [music]);

    /**
     * 查看歌手：歌手名字符串 → 解析成 `platform + id` → 进歌手页。
     *
     * `splitArtistDisplayNames` 保留原名（`"周杰伦 / 方文山"` → `["周杰伦","方文山"]`），
     * 这里只取第一个 —— 一首歌有多个歌手时，用户点的是「这首歌的歌手」，
     * 第一个是主唱，这也是 `ArtistLink` 在全站的处理方式。
     */
    const handleOpenArtist = useCallback(async () => {
        if (!music || busyRef.current) {
            return;
        }
        setOpen(false);

        const [name] = splitArtistDisplayNames(music.artist);
        if (!name) {
            toast.info("这首歌没有歌手信息");
            return;
        }

        busyRef.current = true;
        try {
            // 带上歌名做二次验证：同名歌手很多（`TARA` / `YOASOBI` 都踩过）
            const artist = await resolveArtist(name, music.title);
            if (!artist) {
                toast.warn(`没有找到歌手「${name}」`);
                return;
            }
            navigate(buildArtistPath(artist));
        } finally {
            busyRef.current = false;
        }
    }, [music, navigate]);

    /** 查看专辑：只在三家有专辑详情适配器的平台上可用（见 `ALBUM_DETAIL_PLATFORMS`） */
    const handleOpenAlbum = useCallback(() => {
        if (!music || !canOpenAlbum) {
            return;
        }
        setOpen(false);
        navigate(
            buildAlbumPath({
                platform: music.platform,
                id: albumId,
                title: albumTitle,
                // 拿不到专辑封面时用歌曲封面兜底（专辑页头图）
                artwork: music.artwork,
            }),
        );
    }, [albumId, albumTitle, canOpenAlbum, music, navigate]);

    /** 下载：交给下载器（自带去重与本地过滤），立刻给一条「已入队」的反馈 */
    const handleDownload = useCallback(() => {
        if (!music || !canDownload) {
            return;
        }
        setOpen(false);
        void Downloader.startDownload([music]);
        toast.success("已加入下载队列");
    }, [canDownload, music]);

    /**
     * 进入 Folia 舞台模式（原刷歌页功能行第 4 格的「F」按钮，产品需求挪到这里）。
     *
     * ## 窗口尺寸
     *
     * 刷歌页当前是 **2:3 竖屏**窗口；F 舞台要求「与 MD 主页一致的横屏尺寸」。
     * 所以先 `enterFoliaMode("shuffle")` 切进 Folia（这一刻会立刻起整页模糊过渡，
     * 把后面的窗口变形盖住），再请求主进程 `requestExitShuffleWindow()` —— 它会把
     * 窗口**逐帧还原到进入刷歌前的横屏 bounds**（380ms 动画）。
     *
     * ## 为什么不调 `stopShuffleMode()`
     *
     * `stopShuffleMode()` 会把 `shuffleActiveStore` 置 false，退出 F 就回不到刷歌页了。
     * 这里只需要「还原窗口尺寸」这一半，刷歌状态必须保持 true —— 退出 F 时由
     * `mode-view` 再 `requestEnterShuffleWindow()` 变回竖屏即可（见 `mode.ts` /
     * `folia-view/mode-view.tsx` 的退出逻辑）。
     */
    const handleEnterFolia = useCallback(() => {
        setOpen(false);
        enterFoliaMode("shuffle");
        void requestExitShuffleWindow();
    }, []);

    return (
        <>
            {/*
             * 触发按钮。
             *
             * 尺寸 / 命中区 / `-webkit-app-region: no-drag` 全部来自
             * `.shuffle-view--action`（定义在 `index.scss`，与其余五颗图标按钮共用），
             * 这里只补一条定位（`.shuffle-more--trigger`，见 `more-menu.scss`）。
             */}
            <button
                type="button"
                className="shuffle-view--action shuffle-more--trigger"
                title="更多"
                disabled={!music}
                data-open={open ? "true" : "false"}
                onClick={() => {
                    if (!music) {
                        return;
                    }
                    setOpen((prev) => !prev);
                }}
            >
                {/* 图标尺寸由 `.shuffle-view--action svg` 控制，TSX 不传 size */}
                <SvgAsset iconName="ellipsis-horizontal" />
            </button>

            {menuVisible ? (
                <>
                    {/*
                     * 遮罩：铺满画布，点空白处关闭。
                     *
                     * 必须是 `no-drag`：这层盖住整页，是可拖拽区的话点空白会变成
                     * 「拖动窗口」（`index.scss` 的 `--menu-mask` 同一个理由）。
                     */}
                    <div className="shuffle-more--mask" onClick={close} />

                    <div className="shuffle-more">
                        <button
                            type="button"
                            className="shuffle-more--item"
                            onClick={handleAddToSheet}
                        >
                            <SvgAsset iconName="plus-circle" />
                            <span>添加到歌单</span>
                        </button>

                        <button
                            type="button"
                            className="shuffle-more--item"
                            onClick={() => void handleOpenArtist()}
                        >
                            <SvgAsset iconName="user" />
                            <span>查看歌手</span>
                        </button>

                        <button
                            type="button"
                            className="shuffle-more--item"
                            disabled={!canOpenAlbum}
                            title={
                                canOpenAlbum
                                    ? undefined
                                    : "当前平台暂不支持查看专辑"
                            }
                            onClick={handleOpenAlbum}
                        >
                            <SvgAsset iconName="album" />
                            <span>查看专辑</span>
                        </button>

                        <button
                            type="button"
                            className="shuffle-more--item"
                            disabled={!canDownload}
                            title={canDownload ? undefined : "已下载 / 本地音乐"}
                            onClick={handleDownload}
                        >
                            <SvgAsset iconName="array-download-tray" />
                            <span>下载</span>
                        </button>

                        {/*
                         * Folia 舞台模式：原功能行第 4 格的「F」按钮挪到这里。
                         * 点击直接进入 F 歌词可视化页（窗口会先还原到主页横屏尺寸）。
                         */}
                        <button
                            type="button"
                            className="shuffle-more--item"
                            title="Folia 歌词可视化"
                            onClick={handleEnterFolia}
                        >
                            <SvgAsset iconName="sparkles" />
                            <span>Folia舞台模式</span>
                        </button>
                    </div>
                </>
            ) : null}
        </>
    );
}
