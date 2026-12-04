import Loading from "@/renderer/components/Loading";
import "./index.scss";
import useRemoteThemes from "./hooks/useRemoteThemes";
import SwitchCase from "@/renderer/components/SwitchCase";
import { RequestStateCode } from "@/common/constant";
import ThemeItem from "../ThemeItem";
import ThemePack from "@/shared/themepack/renderer";
import { Trans, useTranslation } from "react-i18next";
import A from "@/renderer/components/A";

export default function RemoteThemes() {
    const [themes, loadingState] = useRemoteThemes();
    const currentTheme = ThemePack.useCurrentThemePack();
    const localThemes = ThemePack.useLocalThemePacks();
    const { t } = useTranslation();

    return (
        <div className="remote-themes-container">
            {/* MeloDock：原版这里指向 MusicFree 作者的主题仓库，已移除 */}
            <SwitchCase.Switch switch={loadingState}>
                <SwitchCase.Case case={RequestStateCode.PENDING_FIRST_PAGE}>
                    <Loading></Loading>
                </SwitchCase.Case>
                <SwitchCase.Case case={RequestStateCode.FINISHED}>
                    <div className="remote-themes-inner-container">
                        {themes.map((it) => (
                            <ThemeItem
                                config={it.config}
                                hash={it.hash}
                                key={it.publishName}
                                type="remote"
                                selected={it.hash && it.hash === currentTheme?.hash}
                                latestInstalled={
                                    it.hash &&
                  localThemes.some((localTheme) => it.hash === localTheme.hash)
                                }
                                installed={
                                    it.id &&
                  localThemes.some((localTheme) => it.id === localTheme.id)
                                }
                            ></ThemeItem>
                        ))}
                    </div>
                </SwitchCase.Case>
                <SwitchCase.Case case={RequestStateCode.ERROR}>
                    <div className="remote-themes-load-error">
                        {t("theme.load_remote_theme_error")}
                    </div>
                </SwitchCase.Case>
            </SwitchCase.Switch>
        </div>
    );
}
