/**
 * @file import-sheet-view/components/PlatformPicker/index.tsx
 * @description
 * 平台选择器（T38）：**从 `listImportAdapters()` 读，绝不写死数组**。
 *
 * 为什么要这样：T42 把酷狗接入注册表之后，这里会自动多出「酷狗音乐」这一项，
 * 不需要回来改本文件。反过来如果写死 `["wy","tx"]`，接了新平台用户也选不到。
 *
 * ## 为什么不是 `listAdapters()`
 *
 * `listAdapters()` 的语义是「**已实测可用**（`tier >= 1 && verified`）」，它同时是
 * 聚合搜索（`searchAllPlatforms`）与搜索结果筛选的数据源。波点（`bodian`）账号读取
 * 已落地但真机未验，产品只允许它进「导入源 + 账号面」，**不允许**进任何搜索结果筛选 ——
 * 所以这里读 `listImportAdapters()`（`verified || importSource`），波点会出现在下拉里，
 * 而搜索链路逐字符不变。
 *
 * 数据经 **IPC**（`@shared/platform-adapter/renderer`）拿：渲染进程不许直接 import
 * 主进程侧的适配器模块（那会把 axios 带进来，且绕过主进程代理）。
 * 只列 `tier >= 1`（已交付）：wy / tx / kg / kw / 汽水都会出现
 * （汽水已从「tier 0 空实现」升到 `tier 1` 真实解析，见 `adapters/qishui.ts` 文件头）。
 */
import { useEffect, useState } from "react";
import PlatformAdapter, { type IAdapterInfo } from "@shared/platform-adapter/renderer";

interface IPlatformPickerProps {
    /** 当前选中平台（空串 = 跟随链接自动识别） */
    value: string;
    /** 选择变化 */
    onChange: (platform: string) => void;
}

/**
 * 平台下拉。
 *
 * @param props 属性
 */
export default function PlatformPicker(props: IPlatformPickerProps) {
    const { value, onChange } = props;
    const [options, setOptions] = useState<IAdapterInfo[]>([]);

    useEffect(() => {
        let alive = true;
        PlatformAdapter.listImportAdapters()
            .then((list) => {
                if (alive) {
                    setOptions(list.filter((adapter) => adapter.tier >= 1));
                }
            })
            .catch(() => {
                if (alive) {
                    setOptions([]);
                }
            });
        return () => {
            alive = false;
        };
    }, []);

    return (
        <div className="import-sheet--picker">
            <span className="import-sheet--picker-label">平台</span>
            <select
                className="import-sheet--select"
                value={value}
                onChange={(event) => onChange(event.target.value)}
            >
                <option value="">自动识别</option>
                {options.map((adapter) => (
                    <option key={adapter.key} value={adapter.key}>
                        {adapter.name}
                    </option>
                ))}
            </select>
            <span className="import-sheet--picker-tip">
                只给了一串数字 id 时需要选平台
            </span>
        </div>
    );
}
