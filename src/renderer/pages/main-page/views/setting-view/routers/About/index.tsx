import { useState } from "react";
import RunLogDialog from "../../components/RunLogDialog";
import "./index.scss";

/**
 * 关于页
 *
 * 只保留一段免责说明：MeloDock 本身不含任何音频内容，
 * 播什么完全取决于用户自己的本地文件或自行导入的音源脚本。
 * 版本号与「检查更新」入口已移除（不再从界面发起更新检查）。
 *
 * 另外提供「运行日志」入口：播放异常时能直接看到每次音源请求的结果。
 */
export default function About() {
    const [logShown, setLogShown] = useState(false);

    return (
        <div className="setting-view--about-container">
            <p className="about-paragraph">
                MeloDock 是一个本地音乐播放器客户端，自身不提供、不存储、不分发任何音频内容。
            </p>
            <p className="about-paragraph">
                播放的音乐来自用户本地文件，或用户自行导入的第三方音源脚本。
            </p>
            <p className="about-paragraph">
                音乐版权归原作者及版权方所有，请支持正版。
            </p>
            <p className="about-paragraph">
                使用第三方音源产生的一切后果由使用者自行承担。
            </p>

            <div className="setting-row">
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={() => setLogShown(true)}
                >
                    查看运行日志
                </div>
            </div>

            {logShown ? <RunLogDialog onClose={() => setLogShown(false)} /> : null}
        </div>
    );
}
