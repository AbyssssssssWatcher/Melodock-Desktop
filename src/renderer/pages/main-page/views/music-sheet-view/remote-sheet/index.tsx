import { useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { toast } from "react-toastify";
import usePluginSheetMusicList from "./hooks/usePluginSheetMusicList";
import MusicSheetlikeView from "@/renderer/components/MusicSheetlikeView";
import MusicSheet from "@/renderer/core/music-sheet";
import {
    saveSongsAsLocalSheet,
    saveSongsAsSubscribedSheet,
} from "@/renderer/core/music-sheet/save-as";
import {
    findSubscribedSheet,
    resolveSheetSubscribeSource,
} from "@/renderer/core/music-sheet/sheet-url";
import SvgAsset from "@/renderer/components/SvgAsset";

export default function RemoteSheet() {
    const { platform, id } = useParams() ?? {};

    /**
     * 这一页是不是**周期性榜单**点进来的。
     *
     * 侧栏「排行榜」的榜单也走这条路由（`/main/musicsheet/<platform>/<id>`），
     * 但榜单是周期性内容，按用户裁决不允许订阅，所以由**来源**在 URL 上打标
     * （`?periodic=1`），这里据此隐藏「订阅」按钮。
     *
     * **为什么用查询参数，而不是 `history.state`**：
     * 早先版本是在来源侧写 `state.usr.isPeriodicToplist = true`、这里读
     * `history.state`，用户实测无效（按钮照样出现）——`history.state` 在这条链路上
     * 的时序 / 来源都不确定：`useNavigate` 的 state 由 router 托管，页面里直接读
     * 全局 `history.state` 拿到的可能是别的条目的值，刷新后更是完全依赖实现细节。
     * 查询参数是 **URL 的一部分**，确定性、可断点、刷新与前进后退都稳定，
     * 也不依赖任何持久化状态或内存标记。
     *
     * **为什么不看 `params`**：同一个 `platform`/`id` 既可能是榜单，也可能是真实歌单
     * （榜单 id 就是平台侧的普通数字 id），路由参数里没有任何字段能区分，
     * **只有来源知道自己是榜单**，所以由来源在 URL 上打标。
     */
    const [searchParams] = useSearchParams();
    const isPeriodicToplist = searchParams.get("periodic") === "1";

    const [state, sheetItem, musicList, getSheetDetail] = usePluginSheetMusicList(
        platform,
        id,
        history.state?.usr?.sheetItem,
    );
    return (
        <MusicSheetlikeView
            musicSheet={sheetItem}
            musicList={musicList}
            state={state}
            onLoadMore={() => {
                getSheetDetail();
            }}
            options={
                <RemoteSheetOptions
                    sheetItem={sheetItem}
                    musicList={musicList}
                    platform={platform ?? ""}
                    listId={id ?? ""}
                    isPeriodicToplist={isPeriodicToplist}
                ></RemoteSheetOptions>
            }
        />
    );
}

interface IProps {
    sheetItem: IMusic.IMusicSheetItem;
    musicList: IMusic.IMusicItem[];
    platform: string;
    listId: string;
    /** 周期性榜单（来自排行榜页）—— 这种内容不允许订阅，只给「收藏」 */
    isPeriodicToplist?: boolean;
}

/**
 * 网络歌单页（平台歌单 / 榜单详情 / 首页热门歌单点进来的页面）的两个落点按钮。
 *
 * ## 为什么是两个按钮（不是原来的一个红心 + 二选一弹窗）
 * 用户对「收藏」和「订阅」的定义是两条**不同的持续承诺**：
 * - 收藏 = 变成本地歌单（快照），之后自己删歌加歌，源歌单再变也不影响；
 * - 订阅 = 在线歌单，启动 / 打开 / 点「更新」时同步源歌单的增删（同一歌单 1 分钟最多一次），自己不能改内容。
 *
 * 把这两件事塞进「点红心 → 弹窗选一个」里，等于让用户在没有上下文的情况下
 * 猜一次；而且收藏（快照）**允许重复收藏**（一次存一份），红心的二元状态
 * 根本表达不了。所以拆成两个并排的按钮：
 * - 「收藏」恒可点（每次生成一份新的本地快照）；
 * - 「订阅」在有同源订阅歌单时变成「已订阅」并置灰，点它就是取消订阅。
 *
 * ## 置灰为什么不用 `data-disabled`
 * 全局样式里 `[data-disabled]:not([data-disabled="false"])` 带 `pointer-events: none`
 * （见 `document/styles/components.scss`），用它就没有点击事件了，
 * 而「已订阅」这个按钮恰恰**要能点**（取消订阅）。所以改用 `data-subscribed` + 局部样式。
 *
 * ## 什么时候不给「订阅」（见 `showSubscribe`）
 * ① 平台拼不出可同步源地址；② 这一页是**周期性榜单**（每周轮换的内容不可订阅，
 * 用户裁决只允许收藏）。两种情况下「收藏」都保留。
 */
function RemoteSheetOptions(props: IProps) {
    const { sheetItem, musicList, platform, listId, isPeriodicToplist = false } = props;

    /** 正在提交的落点；有值时两个按钮都不可点，防重复触达 */
    const [busy, setBusy] = useState<"local" | "subscribed" | null>(null);

    /**
     * 订阅状态 = **库里是否存在同源的订阅歌单**。
     *
     * 历史坑：这里原本读 `useAllStarredSheets()`（旧的 `starredMusicSheets` 偏好表），
     * 但「订阅」现在落到 `upsertSubscribedSheet`（写 `type: "subscribed"` 的真实行），
     * 从来没人往那张偏好表里写 → 状态永远不亮。
     * 判定口径必须和 `saveAsSubscribed` 的落库口径一致，否则按钮必然说谎。
     *
     * `useAllSheets()` 是响应式的：`upsertSubscribedSheet` 写完会
     * `musicSheetsStore.setValue(...)`，订阅成功后按钮立刻变「已订阅」。
     */
    const allSheets = MusicSheet.frontend.useAllSheets();
    const subscribedSheet = useMemo(
        // 判据的唯一实现在 `findSubscribedSheet`（与 `upsertSubscribedSheet` 的去重键同口径）
        () => findSubscribedSheet(allSheets, platform, listId),
        [allSheets, platform, listId],
    );
    const isSubscribed = Boolean(subscribedSheet);

    /**
     * 可同步的源地址：「订阅」按钮的显示判据也是它（`null` → 不渲染按钮）。
     *
     * 唯一决定处是 `resolveSheetSubscribeSource`，三类地址依次尝试：
     * 1. **直取平台（波点）**：没有可解析的公开链接，用 `melodock://sheet/bodian/<id>`
     *    伪协议（同步时走适配器 `getSheetDetail`，不经过 `parseSheet`）；
     * 2. 歌单对象自带 `sourceUrl`；
     * 3. 按平台 + id 拼标准公开链接（wy / tx / kg / kw / qishui）。
     *
     * ⚠️ 顺序不能在这里再写一遍（也不要写回「`platform === "wy"` 否则 QQ」的旧逻辑）：
     * 历史故障就是这里自己拼错平台，导致 kg / kw / qishui 的订阅每分钟拉到另一张歌单。
     * 拼出来的串必须能被同步器解析回**同一平台同一歌单**，否则就是「按钮能点、永远同步失败」。
     */
    const sourceUrl = resolveSheetSubscribeSource({
        platform,
        listId,
        sourceUrl: (sheetItem as { sourceUrl?: string } | undefined)?.sourceUrl,
    });

    /**
     * 基础条件：能不能拼出可同步源地址（未知平台拼不出 → 设了也是永远同步不了的假订阅）。
     */
    const canSubscribe = Boolean(sourceUrl);

    /**
     * 最终是否渲染「订阅」按钮 = 基础条件 **且** 这一页不是周期性榜单。
     *
     * 榜单（每周 / 每天轮换）在用户裁决里属于「周期性内容，不可订阅、只能收藏」：
     * 订阅它等于每次同步都把整份内容换成新的，与「订阅=跟着一张真实歌单同步增删」相反。
     * 判定依据是来源写在 URL 上的 `?periodic=1`（见 `RemoteSheet`），不是 `params`。
     */
    const showSubscribe = canSubscribe && !isPeriodicToplist;

    /**
     * 两个按钮的禁用条件**分开**。
     *
     * 以前是一个 `disabled` 管两个按钮，且含 `!musicList?.length` ——
     * 歌单曲目为空时，已订阅的用户连「取消订阅」都点不了，只能去侧栏右键删。
     * 现在：收藏需要曲目（没歌就没什么可收藏的），订阅只在「还没订阅」时才需要曲目
     * （已订阅时点它是取消订阅，与当前列表有没有歌无关）。
     */
    const localDisabled = busy !== null || !musicList?.length;
    const subscribeDisabled = busy !== null || (!isSubscribed && !musicList?.length);

    /** 订阅按钮文案：提交中 > 已订阅 > 订阅 */
    let subscribeText = isSubscribed ? "已订阅" : "订阅";
    if (busy === "subscribed") {
        subscribeText = isSubscribed ? "取消中…" : "订阅中…";
    }

    /**
     * 收藏 = 落一份本地快照（可重复，每次都是一份新的）。
     *
     * 走 `core/music-sheet/save-as` 的统一实现（与 feed 页同一份代码），
     * 不要在这里重写 addSheet → updateSheet → replaceSheetMusicList 三步。
     */
    const saveAsLocal = async () => {
        if (localDisabled) {
            return;
        }
        setBusy("local");
        try {
            await saveSongsAsLocalSheet({
                title: sheetItem?.title ?? "未命名歌单",
                cover: sheetItem?.artwork,
                description: sheetItem?.description,
                songs: [...musicList],
            });
            toast.success(`已收藏到本地歌单（${musicList.length} 首），可自由编辑`);
        } catch (e) {
            toast.error(`收藏失败：${(e as Error)?.message ?? "未知错误"}`);
        } finally {
            setBusy(null);
        }
    };

    /** 订阅 = 建/更新一张订阅歌单，内容跟源链接同步（事件驱动 + 1 分钟节流，见 `sync/sync-gate.ts`） */
    const saveAsSubscribed = async () => {
        if (subscribeDisabled) {
            return;
        }
        if (!sourceUrl) {
            toast.error("这个平台暂不支持订阅：无法生成可同步的歌单地址");
            return;
        }
        setBusy("subscribed");
        try {
            const result = await saveSongsAsSubscribedSheet({
                sourceUrl,
                sourcePlatform: platform,
                sourceListId: listId,
                title: sheetItem?.title ?? "未命名歌单",
                cover: sheetItem?.artwork,
                description: sheetItem?.description,
                songs: [...musicList],
            });
            if (result.created) {
                toast.success(`已订阅（${musicList.length} 首）：启动、打开或点「更新」时同步，同一歌单 1 分钟最多一次`);
            } else {
                // 并发场景（另一个窗口刚订阅过）会走到这里：内容已刷新，不算失败
                toast.info(`已更新订阅内容（${musicList.length} 首）：启动、打开或点「更新」时同步，同一歌单 1 分钟最多一次`);
            }
        } catch (e) {
            toast.error(`订阅失败：${(e as Error)?.message ?? "未知错误"}`);
        } finally {
            setBusy(null);
        }
    };

    /**
     * 取消订阅 = 删掉那张同源订阅歌单。
     *
     * 不再调 `unstarMusicSheet`（它维护的是废弃的 `starredMusicSheets` 偏好表，
     * 删了也不会影响库里的订阅歌单，状态自然不灭）。
     * `removeSheet` 会同时清掉内存 store，`isSubscribed` 随之变回 false。
     */
    const unsubscribe = async () => {
        if (!subscribedSheet?.id || busy !== null) {
            return;
        }
        setBusy("subscribed");
        try {
            await MusicSheet.frontend.removeSheet(subscribedSheet.id);
            toast.success("已取消订阅");
        } catch (e) {
            toast.error(`取消订阅失败：${(e as Error)?.message ?? "未知错误"}`);
        } finally {
            setBusy(null);
        }
    };

    return (
        <>
            <div
                role="button"
                className="option-button"
                data-type="normalButton"
                data-disabled={localDisabled}
                title="收藏为本地歌单：生成一份可自由增删的快照，不再跟随源歌单变化"
                onClick={() => {
                    void saveAsLocal();
                }}
            >
                <SvgAsset iconName="heart-outline"></SvgAsset>
                <span>{busy === "local" ? "收藏中…" : "收藏"}</span>
            </div>
            {/*
             * 「订阅」按钮**整个不渲染**而不是置灰，见 `showSubscribe` 的两个否条件：
             * ① 拼不出可同步源地址（未知平台）—— 渲染一个点了必然失败的按钮，
             *    或者写一条永远同步不了的订阅（红点常驻），比「没有这个按钮」更糟；
             * ② 这一页是周期性榜单（每周轮换的内容只允许收藏）。
             * 「收藏」不依赖源地址、也不受周期性限制，恒保留。
             */}
            {showSubscribe ? (
                <div
                    role="button"
                    className="option-button"
                    data-type="normalButton"
                    data-disabled={subscribeDisabled}
                    data-subscribed={isSubscribed}
                    title={
                        isSubscribed
                            ? "已订阅：内容在启动 / 打开 / 点「更新」时跟随源歌单同步，点此取消订阅"
                            : "订阅为在线歌单：启动 / 打开 / 点「更新」时同步源歌单的增删，不能手动改内容"
                    }
                    onClick={() => {
                        if (isSubscribed) {
                            void unsubscribe();
                        } else {
                            void saveAsSubscribed();
                        }
                    }}
                >
                    {/*
                     * 这里**只有文字，不带图标**。
                     * 原先放的是 `repeat-song`（单曲循环）/ `check-circle`，用户实测反馈
                     * 「订阅按钮前面多了一个单曲循环的图标」，与「订阅=在线歌单自动同步」
                     * 的语义也不搭（那个图标在播放器里表示循环模式）。「收藏」的红心保留。
                     */}
                    <span>{subscribeText}</span>
                </div>
            ) : null}
        </>
    );
}
