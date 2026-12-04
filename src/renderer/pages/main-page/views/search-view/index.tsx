import { useEffect } from "react";
import { useMatch, useNavigate } from "react-router-dom";
import "./index.scss";
import PlatformFilterBar from "@/renderer/components/PlatformFilterBar";
import { Tab } from "@headlessui/react";
import { supportedMediaType } from "@/common/constant";
import { useTranslation } from "react-i18next";
import SearchResult from "./components/SearchResult";
import useSearch from "./hooks/useSearch";
import { currentMediaTypeStore, resetStore } from "./store/search-result";
import searchPlatformStore, {
    ALL_SEARCH_PLATFORMS,
    pickDefaultSearchPlatform,
    selectSearchPlatform,
} from "./store/search-platform";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import PluginManager from "@shared/plugin-manager/renderer";
import PlatformAuth from "@shared/platform-auth/renderer";

/**
 * 搜索页四个 tab 的标题词条。
 *
 * ⚠️ 只有 `artist` 走单独的 key，原因：通用的 `media.media_type_artist` 是「作者」，
 * 那个词被插件表（插件作者）、主题作者、下载列表、MusicList 等 5 处复用 ——
 * 在搜索页把它改成「歌手」，插件作者就会显示成"歌手"，属于改一处崩四处。
 * 所以搜索页自带一张映射表，只覆盖自己这一处文案。
 */
const SEARCH_TAB_LABEL_KEY: Record<
    (typeof supportedMediaType)[number],
    string
> = {
    music: "media.media_type_music",
    album: "media.media_type_album",
    artist: "search_result_page.type_artist",
    sheet: "media.media_type_sheet",
};

/**
 * 搜索平台筛选（**单选**）。
 *
 * 改造前是「多选集合 + 全选按钮」，用户要求与首页平台筛选器保持一致：
 * 每次只显示当前那一家（没有「全部」）。默认值 = 第一个已登录平台，
 * 由组件里的 effect 问主进程后落位（模块加载时没有同步的登录态可用）。
 *
 * ⚠️ 语义与首页 `components/PlatformFilter` **不同**，不要直接复用：
 * 那边筛的是「账号数据来自哪个平台」（wy / tx / kg，未登录画灰、点了去登录）；
 * 这里是「去哪个平台搜」，四家都匿名可搜（酷我 `kw` 甚至没有账号入口），
 * 所以图标条只负责「单选 + 选中态」，不做灰态与登录引导。
 */
export default function SearchView() {
    const match = useMatch("/main/search/:query");
    const query = decodeURIComponent(match?.params?.query ?? "");

    const { t } = useTranslation();
    const search = useSearch();

    const selectedPlatforms = searchPlatformStore.useValue();
    /** 单选：取第一项（空数组 = 登录态还没问回来，此时不发内置平台搜索） */
    const selectedPlatform = selectedPlatforms[0];

    const navigate = useNavigate();

    /**
     * 默认选中**第一个已登录平台**。
     *
     * 登录状态只能异步问（`PlatformAuth.getAccounts()`）；问不到（preload 缺失 /
     * IPC 失败）时由 {@link pickDefaultSearchPlatform} 回落到清单第一项，
     * 保证筛选器永远有一个选中平台、搜索永远有目标。
     *
     * 只跑一次：之后用户手动切换就按用户的选择来，登录 / 登出不会把当前选择顶掉
     * （这里是「搜索来源」筛选，不是「跟随账号」的开关）。
     */
    useEffect(() => {
        let alive = true;
        void (async () => {
            let loggedIn: string[] = [];
            try {
                const accounts = await PlatformAuth.getAccounts();
                loggedIn = accounts
                    .filter(
                        (account) =>
                            account?.status === "loggedIn" && Boolean(account?.platform),
                    )
                    .map((account) => account.platform);
            } catch {
                /* 桥未注入 / IPC 失败：按「一家都没登录」处理，仍有兜底平台 */
                loggedIn = [];
            }
            if (!alive) {
                return;
            }
            selectSearchPlatform(pickDefaultSearchPlatform(loggedIn));
        })();
        return () => {
            alive = false;
        };
    }, []);

    /**
     * 搜索：关键词变化或**切换平台**时重搜当前 tab。
     *
     * 平台还没落值时（`selectedPlatform` 为 `undefined`）不发内置平台请求 ——
     * 否则会先用兜底平台搜一遍、请求回来后又被用户真正的默认平台顶掉，
     * 界面上表现为「结果闪一下换一家」。
     */
    useEffect(() => {
        if (query && selectedPlatform) {
            const currentType = currentMediaTypeStore.getValue();
            search(query, 1, currentType);
        }
    }, [query, selectedPlatform]);

    useEffect(() => {
        return () => {
            resetStore();
        };
    }, []);

    return (
        <div id="page-container" className="page-container search-view-container">
            <div className="search-header">
                <span className="highlight">「{decodeURIComponent(query)}」</span>
                {t("search_result_page.search_result_title")}
            </div>

            {/*
             * 搜索平台筛选：与首页同款原生图标条，**单选**。
             * 原「全部 / 全选平台」已删除 —— 选中的那一家就是唯一的搜索来源。
             */}
            <div className="search-view--platform-row">
                <PlatformFilterBar
                    platforms={ALL_SEARCH_PLATFORMS}
                    selected={selectedPlatforms}
                    onChange={(platform) => {
                        selectSearchPlatform(platform as SheetPlatform);
                    }}
                    ariaLabel="搜索平台"
                />
            </div>
            {/*
             * 搜索结果**始终渲染**：搜索主力是内置平台直连源（wy/tx/kg/kw），
             * 插件只是可选的额外来源。旧逻辑在「一个插件都没装」时整页换成
             * `NoPlugin`（引导去插件管理），隐藏插件入口后这会变成「搜索页永远
             * 让你装插件」——等于把搜索功能藏了。
             */}
            <Tab.Group
                    defaultIndex={history.state?.usr?.mediaIndex ?? 0}
                    onChange={(index) => {
                        currentMediaTypeStore.setValue(supportedMediaType[index]);
                        // 获取history
                        navigate("", {
                            replace: true,
                            state: {
                                mediaIndex: index,
                            },
                        });
                    }}
                >
                    <Tab.List className="tab-list-container">
                        {supportedMediaType.map((type) => (
                            <Tab key={type} as="div" className="tab-list-item">
                                {t(SEARCH_TAB_LABEL_KEY[type])}
                            </Tab>
                        ))}
                    </Tab.List>
                    <Tab.Panels className={"tab-panels-container"}>
                        {supportedMediaType.map((type) => (
                            <Tab.Panel className="tab-panel-container" key={type}>
                                <SearchResult
                                    type={type}
                                    plugins={PluginManager.getSortedSearchablePlugins(type)}
                                    query={query}
                                ></SearchResult>
                            </Tab.Panel>
                        ))}
            </Tab.Panels>
            </Tab.Group>
        </div>
    );
}