import { setupI18n } from "@/shared/i18n/renderer";
import AppConfig from "@shared/app-config/renderer";

/**
 * 皮肤窗口的启动流程。
 *
 * 比迷你窗口简单：不需要消息总线、不需要播放状态，
 * 只需要拿到配置（读写都靠它）就能工作。
 */
export default async function bootstrap() {
    await AppConfig.setup();
    await setupI18n();
}
