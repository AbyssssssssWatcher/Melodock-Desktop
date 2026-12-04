import "./index.scss";
import RadioGroupSettingItem from "../../components/RadioGroupSettingItem";
import ListBoxSettingItem from "../../components/ListBoxSettingItem";
import Downloader, { AUTO_QUALITY } from "@/renderer/core/downloader";
import { DOWNLOAD_QUALITY_CHOICES } from "@/renderer/core/downloader/quality-plan";
import PathSettingItem from "../../components/PathSettingItem";
import { useTranslation } from "react-i18next";
import useAppConfig from "@/hooks/useAppConfig";


const concurrencyList = Array(20)
    .fill(0)
    .map((_, index) => index + 1);

/**
 * 「自动」档的展示文案。
 *
 * 语言包里没有对应 key，且这一档是下载侧独有概念（播放页没有这个选项），
 * 所以写死中文，不去污染 `media.music_quality_*`。
 */
const AUTO_QUALITY_LABEL = "自动（最高音质优先）";


export default function Download() {
    const { t } = useTranslation();
    /** 当前档位：用它在选中「自动」时给出对应的说明文案 */
    const defaultQuality = useAppConfig("download.defaultQuality");
    const isAutoQuality = defaultQuality === AUTO_QUALITY;

    return (
        <div className="setting-view--download-container">
            <PathSettingItem
                keyPath="download.path"
                label={t("settings.download.download_folder")}
            ></PathSettingItem>
            <ListBoxSettingItem
                keyPath="download.concurrency"
                options={concurrencyList}
                onChange={(_evt, newConfig) => {
                    Downloader.setDownloadingConcurrency(newConfig);
                }}
                label={t("settings.download.max_concurrency")}
            ></ListBoxSettingItem>
            {/* 五档：自动 + MF 四档。「自动」= 和播放一样，从最高档开始请求 */}
            <RadioGroupSettingItem
                label={t("settings.download.default_download_quality")}
                keyPath="download.defaultQuality"
                options={DOWNLOAD_QUALITY_CHOICES}
                renderItem={(item) => {
                    if (item === AUTO_QUALITY) {
                        return AUTO_QUALITY_LABEL;
                    }
                    return t("media.music_quality_" + item);
                }}
            ></RadioGroupSettingItem>
            <p className="setting-view--download-hint setting-view--download-hint--inline">
                {isAutoQuality
                    ? "与播放一致：优先请求最高档，取不到自动降档"
                    : "固定从所选档位开始请求；取不到时按「播放设置」里的降档策略处理"}
            </p>
            {/* 下载侧不再有自己的「取不到时」：降档发生在取源服务内部，与播放共用一条链路。
                以前这里有个开关，但服务层只读 playMusic.whenQualityMissing，设了不生效 ——
                这种「设了没反应」的控件比没有更糟，直接删掉，只留一句指路说明。 */}
            <p className="setting-view--download-hint">
                降档策略与播放共用一套：在「播放设置」里调整「取不到时」。
            </p>
        </div>
    );
}
