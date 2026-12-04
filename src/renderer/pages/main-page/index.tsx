import { Navigate, Route, Routes } from "react-router-dom";
import SideBar from "./components/SideBar";
import RightClickBack from "./components/RightClickBack";
import NavigationHierarchySync from "./components/NavigationHierarchy";
import AppHeader from "@renderer/components/Header";
import MusicBar from "@renderer/components/MusicBar";
import HomeView from "./views/home-view";
import SourceManagerView from "./views/source-manager-view";
import SourceScriptDetailView from "./views/source-manager-view/script-detail";
import PlatformRoutingView from "./views/platform-routing-view";
import PlatformRoutingDetailView from "./views/platform-routing-view/platform-detail";
import PluginManagerView from "./views/plugin-manager-view";
import MusicSheetView from "./views/music-sheet-view";
import SearchView from "./views/search-view";
import AlbumView from "./views/album-view";
import AccountAlbumsView from "./views/account-albums-view";
import RadioListView from "./views/radio-list-view";
import ArtistView from "./views/artist-view";
import ToplistView from "./views/toplist-view";
import TopListDetailView from "./views/toplist-detail-view";
import RecommendSheetsView from "./views/recommend-sheets-view";
import SettingView from "./views/setting-view";
import LocalMusicView from "./views/local-music-view";
import Empty from "@/renderer/components/Empty";
import DownloadView from "./views/download-view";
import ThemeView from "./views/theme-view";
import RecentlyPlayView from "./views/recently-play-view";
import ImportSheetView from "./views/import-sheet-view";
import EchoView from "./views/echo-view";
import FeedView from "./views/feed-view";
import ShuffleView from "./views/shuffle-view";
import FoliaModeView from "./views/folia-view/mode-view";
import LiquidGlassDefs from "@renderer/components/glass/LiquidGlassDefs";
import { shuffleActiveStore } from "./views/shuffle-view/store";
import { foliaActiveStore } from "@renderer/core/folia/mode";

import "./index.scss";

export default function MainPage() {
    /**
     * 刷歌模式。
     *
     * 用一个布尔状态而不是新增路由：刷歌要**同时**隐藏侧边栏、隐藏播放条、
     * 把整窗交给 `ShuffleView`（窗口本身已经被主进程变成 2:3 竖屏）。
     * 路由只能替换 `.body-container` 里的内容，换不掉同级的外壳，
     * 而且会在历史记录里留下一条 `/main/shuffle`（返回键行为会变怪）。
     */
    const shuffleMode = shuffleActiveStore.useValue();

    /**
     * Folia 模式（整窗歌词可视化）。
     *
     * **必须排在刷歌模式之前判**：从刷歌页点 F 进 Folia 时
     * `shuffleActiveStore` 仍是 `true`（窗口要保持在 2:3 竖屏），
     * 先判 Folia 才能让整窗交给画面；退出 Folia 后 `shuffleMode` 仍为真，
     * 自然回到刷歌页 —— 用户要求的「进 Folia 窗口大小和来源页一致」就是这样成立的。
     */
    const foliaMode = foliaActiveStore.useValue();

    if (foliaMode) {
        return <FoliaModeView></FoliaModeView>;
    }

    if (shuffleMode) {
        return <ShuffleView></ShuffleView>;
    }

    return (
        <div className="main-layout">
            {/*
              液态玻璃的 SVG 噪声位移滤镜（`filter#md-liquid-glass`）。
              顶栏与播放条共用同一张滤镜（噪声从各自元素左上角起算，不需要按尺寸重建）。
              整页只挂一份，避免重复 id（Chromium 只认第一个）。
            */}
            <LiquidGlassDefs></LiquidGlassDefs>
            {/*
              右键返回上一页（默认开启，设置页「常规」里可关）。
              只挂在常规布局里：Folia / 刷歌模式在上方就整窗接管了，不会渲染到这里；
              F 的 `<webview>` 内部右键也不会冒泡到宿主 window。
            */}
            <RightClickBack></RightClickBack>
            <SideBar></SideBar>
            <div className="main-column">
                {/* 顶栏只横跨内容列，侧栏因此能顶到窗口最左上角 */}
                <AppHeader></AppHeader>
                <div className="body-container">
                    <Routes>
                        {/* 默认落首页：无界的主入口是每日推荐，不是榜单 */}
                        <Route index element={<Navigate to="home" replace></Navigate>}></Route>
                        <Route path="home" element={<HomeView></HomeView>}></Route>
                        <Route
                            path="source-manager"
                            element={<SourceManagerView></SourceManagerView>}
                        ></Route>
                        {/*
                          音源二级页：`/main/source-manager/:scriptId`。
                          一级页与二级页共用同一个 `source-manager` 前缀，由
                          `page-levels.ts` 按「有没有第二段」区分层级 —— 一级页返回首页，
                          二级页返回到音源管理并恢复卡片容器滚动位置。
                        */}
                        <Route
                            path="source-manager/:scriptId"
                            element={<SourceScriptDetailView></SourceScriptDetailView>}
                        ></Route>
                        {/*
                          平台路由：二级页（挂在音源管理之下），平台详情是它的三级页。
                          本轮只注册路由并指向占位组件，具体实现由 P6 负责。
                        */}
                        <Route
                            path="platform-routing"
                            element={<PlatformRoutingView></PlatformRoutingView>}
                        ></Route>
                        <Route
                            path="platform-routing/:platform"
                            element={<PlatformRoutingDetailView></PlatformRoutingDetailView>}
                        ></Route>
                        <Route path="search/:query" element={<SearchView></SearchView>}></Route>
                        <Route
                            path="plugin-manager-view"
                            element={<PluginManagerView></PluginManagerView>}
                        ></Route>
                        <Route
                            path="musicsheet/:platform/:id"
                            element={<MusicSheetView></MusicSheetView>}
                        ></Route>
                        {/* 首页四卡落地页：feed/daily | feed/hot | feed/new | feed/brush */}
                        <Route path="feed/:kind" element={<FeedView></FeedView>}></Route>
                        <Route
                            path="album/:platform/:id"
                            element={<AlbumView></AlbumView>}
                        ></Route>
                        {/* 账号收藏的专辑（侧栏「专辑」+ 首页「私藏专辑 · 更多」） */}
                        <Route
                            path="account-albums"
                            element={<AccountAlbumsView></AccountAlbumsView>}
                        ></Route>
                        {/* 电台入口卡的落地列表页（汽水场景目录 / 探索 / 场景电台、波点为你推荐） */}
                        <Route
                            path="radio-list/:platform/:kind"
                            element={<RadioListView></RadioListView>}
                        ></Route>
                        <Route
                            path="artist/:platform/:id"
                            element={<ArtistView></ArtistView>}
                        ></Route>
                        <Route path="toplist" element={<ToplistView></ToplistView>}></Route>
                        {/*
                          榜单详情：**必须带 `:id`**。
                          榜单 id 不是歌单 id（`wy` 恰好同号，tx / kg / kw 都不是），
                          详情页要靠它调 `getToplistDetail(platform, id)`；
                          旧路由只有 `:platform`，id 只能从 `history.state` 里捞，
                          刷新 / 直链进来就丢，等于打不开。
                        */}
                        <Route
                            path="toplist-detail/:platform/:id"
                            element={<TopListDetailView></TopListDetailView>}
                        ></Route>
                        <Route
                            path="recommend-sheets"
                            element={<RecommendSheetsView></RecommendSheetsView>}
                        ></Route>
                        <Route
                            path="local-music"
                            element={<LocalMusicView></LocalMusicView>}
                        ></Route>
                        <Route path="download" element={<DownloadView></DownloadView>}></Route>
                        <Route path="setting" element={<SettingView></SettingView>}></Route>
                        <Route path="theme" element={<ThemeView></ThemeView>}></Route>
                        <Route
                            path="recently_play"
                            element={<RecentlyPlayView></RecentlyPlayView>}
                        ></Route>
                        <Route
                            path="import-sheet"
                            element={<ImportSheetView></ImportSheetView>}
                        ></Route>
                        <Route path="echo" element={<EchoView></EchoView>}></Route>
                        {/*
                          Folia 是**模式**而不是路由：整窗由 `MainPage` 顶部判
                          `foliaActiveStore` 后交给 `FoliaModeView`，这里不再有
                          `/main/folia`（路由换不掉侧栏 / 播放条，见顶部注释）。
                        */}
                        <Route path="*" element={<Empty></Empty>}></Route>
                    </Routes>
                </div>
                {/* 播放条只占内容列宽度：左侧栏因此能一路顶到窗口左下角 */}
                <MusicBar></MusicBar>
            </div>
            {/*
              层级导航同步器（无 UI）：
              - 维护「一级页 / 二级页」层级栈，返回按钮按它跳，不再用 navigate(-1)；
              - 记录 / 恢复一级页的滚动位置（详情页返回父页不回到顶部）。
              放在路由树**之后**，保证它的 effect 在页面自身的挂载 effect 之后执行。
            */}
            <NavigationHierarchySync></NavigationHierarchySync>
        </div>
    );
}
