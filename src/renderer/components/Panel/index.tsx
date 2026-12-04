import Store from "@/common/store";
import templates from "./templates";
import { useMemo } from "react";
import { createPortal } from "react-dom";

type ITemplate = typeof templates;
type IPanelType = keyof ITemplate;

interface IPanelInfo {
    type: IPanelType | null;
    payload: any;
}

const panelStore = new Store<IPanelInfo>({
    type: null,
    payload: null,
});

export default function PanelComponent() {
    const modalState = panelStore.useValue();

    return useMemo(() => {
        if (!modalState.type) {
            return null;
        }
        const Component = templates[modalState.type];
        /**
         * 挂到 body 上。
         *
         * 播放页是 Portal + fixed + z-index:5000 的独立层，
         * 面板如果留在 .body-container 里，两者不在同一个层叠上下文，
         * z-index 再高也可能被压住（表现就是「点了没反应」）。
         */
        return createPortal(
            <Component {...(modalState.payload ?? {})}></Component>,
            document.body,
        );
    }, [modalState]);
}

export function showPanel<T extends keyof ITemplate>(
    type: T,
    payload?: Parameters<ITemplate[T]>[0],
) {
    panelStore.setValue({
        type,
        payload,
    });
}

export function hidePanel() {
    panelStore.setValue({
        type: null,
        payload: null,
    });
}


export function getCurrentPanel(){
    return panelStore.getValue();
}
