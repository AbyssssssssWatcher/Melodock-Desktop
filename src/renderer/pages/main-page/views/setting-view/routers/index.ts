/** 配置 */
import About from "./About";
// 备份与恢复配置尚未适配 MeloDock，暂不展示；恢复备份/更新页时，把这两行 import 与下方对应路由项一起放开
// import Backup from "./Backup";
import Download from "./Download";
import Lyric from "./Lyric";
import Network from "./Network";
import Normal from "./Normal";
import PlayMusic from "./PlayMusic";
import Plugin from "./Plugin";
import ShortCut from "./ShortCut";
// 软件更新页已恢复（B2 一键检测更新）
import Update from "./Update";

export default [
    {
        id: "normal",
        component: Normal,
    },
    {
        id: "playMusic",
        component: PlayMusic,
    },
    {
        id: "download",
        component: Download,
    },
    {
        id: "lyric",
        component: Lyric,
    },
    {
        id: "plugin",
        component: Plugin,
    },
    {
        id: "shortCut",
        component: ShortCut,
    },
    {
        id: "network",
        component: Network,
    },
    // 备份与恢复配置尚未适配 MeloDock，暂不展示；恢复时把 import 和路由项一起放开
    // {
    //     id: "backup",
    //     component: Backup,
    // },
    {
        id: "update",
        component: Update,
    },
    {
        id: "about",
        component: About,
    },
];
