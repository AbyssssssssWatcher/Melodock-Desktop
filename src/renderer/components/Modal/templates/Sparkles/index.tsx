import Base from "../Base";
import "./index.scss";

/**
 * 关于弹窗
 *
 * 原版是 MeloDock 开发者的个人介绍（含公众号二维码、开源地址、个人署名），
 * 已整体替换为 MeloDock 自己的产品说明，不再包含任何原作者信息。
 */
export default function Sparkles() {
    return (
        <Base withBlur defaultClose>
            <div className="modal--sparkles-container shadow backdrop-color">
                <Base.Header>关于 MeloDock</Base.Header>
                <div className="modal--body-container">
                    <p>MeloDock 是一个 Windows 桌面音乐播放器，把手机上的听歌习惯搬到桌面。</p>
                    <p>
                        它本身不内置任何音源。播放地址来自你自己导入的「音源脚本」（落雪格式的
                        .js 文件）——脚本决定一首歌从哪里取到音频，MeloDock 只负责转发请求、校验
                        拿回来的地址、然后交给播放器。
                    </p>
                    <p>
                        搜索、歌单解析、推荐这些能力走各音乐平台的公开接口，与你在网页版未登录时
                        能看到的内容一致。
                    </p>
                    <p>
                        播放链路会做多音源轮换：一个源取不到就换下一个，同平台降档重试，跨平台按
                        歌名与歌手严格匹配兜底；所有地址在播放前都会做一次流探测，避免「看起来有
                        地址、点开是静音」。
                    </p>
                    <p className="footer">MeloDock · 仅供个人使用</p>
                </div>
            </div>
        </Base>
    );
}
