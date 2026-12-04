import ReactDOM from "react-dom/client";

import bootstrap from "./bootstrap";
import SkinSettingsPage from "../pages";

import "react-toastify/dist/ReactToastify.css";
import "./styles/index.scss";

const rootElement = document.getElementById("root");

/**
 * 皮肤窗口的挂载流程。
 *
 * ## 为什么 bootstrap 失败也要渲染
 * 这里原来是 `bootstrap().then(render)`：只要 `AppConfig.setup()` 或 i18n 初始化
 * 抛一次（比如 preload 没注入 → `window["@shared/app-config"]` 是 undefined），
 * `.then` 就永远不执行，窗口里**一个 DOM 都不画**，用户看到的是一片白 ——
 * 既没有报错也没有控件，连「哪里坏了」都无从判断。
 *
 * 现在改成 `finally(render)`：
 * - 面板照常画出来（所有读配置的地方都有默认值兜底，见 `pages/index.tsx`）；
 * - 真正失败的原始异常写在 console 里，并从 `document` 上挂一个 `data-boot-error`
 *   属性，排查时不必再去猜。
 */
bootstrap()
    .catch((e) => {
        // eslint-disable-next-line no-console
        console.error("[skin-window] 启动流程失败，面板将以默认值渲染：", e);
        document.documentElement.dataset.bootError = String((e as Error)?.message ?? e);
    })
    .then(() => {
        if (!rootElement) {
            // eslint-disable-next-line no-console
            console.error("[skin-window] 找不到 #root，检查 index.html");
            return;
        }
        ReactDOM.createRoot(rootElement).render(<SkinSettingsPage />);
    });