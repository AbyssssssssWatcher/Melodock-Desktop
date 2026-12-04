import { hideModal, showModal } from "../..";
import Base from "../Base";
import { toast } from "react-toastify";
import { useTranslation } from "react-i18next";
import "./index.scss";
import PluginManager from "@shared/plugin-manager/renderer";
import PlatformAdapter from "@shared/platform-adapter/renderer";

interface IProps {
    plugins: IPlugin.IPluginDelegate[];
}

/**
 * 内置平台：网易云 / QQ。
 *
 * 落雪音源脚本**不提供 `importMusicSheet`**（它们只负责取播放地址），
 * 所以歌单导入必须走 `platform-adapter` 的公开接口解析。
 * 这两项始终显示，不受插件列表影响。
 */
const BUILTIN_IMPORT_PLATFORMS = [
    { key: "wy", name: "网易云音乐", hint: "支持歌单链接、分享文本、歌单 id" },
    { key: "tx", name: "QQ音乐", hint: "支持歌单链接、分享文本、歌单 id" },
];

/**
 * 插件导入源开关。
 *
 * 插件能力没有测试/打磨过，产品里不暴露任何插件入口（侧栏「插件管理」也已隐藏）。
 * 置 `true` 即可恢复这条列表；解析逻辑与插件协议都还在，不需要改别处。
 */
const PLUGIN_SOURCES_ENABLED = false;

export default function ImportMusicSheet(props: IProps) {
    const { plugins } = props;

    const { t } = useTranslation();

    /**
     * 走内置平台解析：粘贴链接 → 解析 → 交给「添加到歌单」弹窗。
     *
     * @param platformName 平台展示名
     */
    const importFromBuiltin = (platformName: string) => {
        hideModal();
        showModal("SimpleInputWithState", {
            title: `从${platformName}导入`,
            withLoading: true,
            loadingText: "正在解析歌单…",
            placeholder: "粘贴歌单链接或分享文本，例如 https://music.163.com/playlist?id=xxx",
            maxLength: 2000,
            onOk: async (text: string) => {
                const input = String(text ?? "").trim();
                if (!input) {
                    throw new Error("请粘贴歌单链接");
                }
                return PlatformAdapter.parseSheet(input);
            },
            onPromiseResolved: (result) => {
                const parsed = result as
                    | { kind: "sheet"; sheet: { name?: string; songs?: IMusic.IMusicItem[] } }
                    | { kind: "song"; song: IMusic.IMusicItem };

                const musicItems =
                    parsed?.kind === "sheet" ? (parsed.sheet?.songs ?? []) : [parsed.song];
                const filled = musicItems.filter(Boolean);

                if (filled.length === 0) {
                    toast.warn("没有解析到歌曲，请检查链接是否正确");
                    return;
                }

                hideModal();
                toast.success(
                    parsed?.kind === "sheet"
                        ? `已解析《${parsed.sheet?.name ?? "歌单"}》共 ${filled.length} 首`
                        : "已解析 1 首单曲",
                );
                showModal("AddMusicToSheet", {
                    musicItems: filled,
                });
            },
            onPromiseRejected: (reason) => {
                // 解析失败原因已在主进程转成中文（链接无效 / 接口挂了 / 需登录）
                const message =
                    (reason as Error)?.message && (reason as Error).message !== "[object Object]"
                        ? (reason as Error).message
                        : "导入失败，请检查链接后重试";
                toast.error(message);
            },
        });
    };

    return (
        <Base withBlur={false}>
            <div className="modal--import-music-sheet shadow backdrop-color">
                <Base.Header>{t("plugin.method_import_music_sheet")}</Base.Header>
                <div className="content-container">
                    {/* 内置平台：始终可用 */}
                    {BUILTIN_IMPORT_PLATFORMS.map((item) => (
                        <div
                            role="button"
                            key={item.key}
                            className="plugin-item"
                            title={item.hint}
                            onClick={() => importFromBuiltin(item.name)}
                        >
                            {item.name}
                        </div>
                    ))}

                    {/* MF 插件入口已隐藏：插件能力没有测试/打磨过，不对外暴露（代码保留，置 true 即可恢复） */}
                    {PLUGIN_SOURCES_ENABLED && plugins?.map((it) => (
                        <div
                            role="button"
                            key={it.hash}
                            className="plugin-item"
                            onClick={() => {
                                hideModal();
                                showModal("SimpleInputWithState", {
                                    title: t("plugin.method_import_music_sheet"),
                                    withLoading: true,
                                    loadingText: t("plugin_management_page.importing_media"),
                                    placeholder: t(
                                        "plugin_management_page.placeholder_import_music_sheet",
                                        {
                                            plugin: it.platform,
                                        },
                                    ),
                                    maxLength: 1000,
                                    onOk(text) {
                                        return PluginManager.callPluginDelegateMethod(
                                            it,
                                            "importMusicSheet",
                                            text.trim(),
                                        );
                                    },
                                    onPromiseResolved(result) {
                                        hideModal();
                                        showModal("AddMusicToSheet", {
                                            musicItems: result as IMusic.IMusicItem[],
                                        });
                                    },
                                    onPromiseRejected() {
                                        toast.error(t("plugin_management_page.import_failed"));
                                    },
                                    hints: it.hints?.importMusicSheet,
                                });
                            }}
                        >
                            {it.platform}
                        </div>
                    ))}
                </div>
            </div>
        </Base>
    );
}
