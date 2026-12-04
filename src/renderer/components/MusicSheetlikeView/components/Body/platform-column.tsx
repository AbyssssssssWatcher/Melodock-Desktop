/**
 * @file components/MusicSheetlikeView/components/Body/platform-column.tsx
 * @description
 * 「我喜欢」列表里的**「平台」列**（`MusicList` 的 `extraColumns` 扩展点）：
 * 用**平台原生图标**表示「这条喜欢来自 / 同步到了哪个平台」。
 *
 * ## 从「重复」列改过来的（用户要求）
 *
 * 改造前这一列叫「重复」，只在**有重复**时才出现，且语义是「同名同歌手第 2 条起」。
 * 用户反馈这个列语义差、还挤占了行尾操作列。现在：
 * - **每一行都有值**（不会出现空白单元格）：同步到哪家就显示哪家的原生图标；
 *   没同步到任何平台（未登录 / 开关关闭 / 不支持 / 失败）显示 **MeloDock** 图标；
 * - 只在「我喜欢」挂载（判定见 `shouldShowLikedSourceColumn`），其它歌单页一行不动；
 * - 重复仍然会被标记，但**不再占列**：改成工具行里的提示条 + 「清理重复项」按钮
 *   （见 `Body/index.tsx`），用户要清理时是显式动作。
 *
 * ## 取值规则放在纯函数里
 *
 * 真正的判定（标记 → 同步记录 → 自身平台 → MD）在
 * `@renderer/core/like-sync/liked-source` 的 `resolveLikedSourcePlatform` 里，
 * 有独立单测；这里只负责「把结果画成图标」。
 *
 * ## 图标只能用原版资源
 *
 * - 五家平台：`components/PlatformIcon`（资源来自 `assets/platforms/*.svg`，
 *   全站唯一一张原生图标表，**禁止自绘 / 改色**）；
 * - MeloDock：`assets/imgs/logo.png`（品牌 logo 本体）。
 */

import type { ColumnDef } from "@tanstack/react-table";

import PlatformIcon from "@/renderer/components/PlatformIcon";
import {
    LIKE_SOURCE_MD,
    resolveLikedSourcePlatform,
    shouldShowLikedSourceColumn,
} from "@renderer/core/like-sync/liked-source";
import { getLikedSourcePlatformRecord } from "@renderer/core/like-sync/liked-source-record";

/** 列 id（`MusicList` 用它做列显隐 / 记忆键，必须稳定） */
export const LIKED_PLATFORM_COLUMN_ID = "sheet-source-platform";

/**
 * 列宽。
 *
 * 内容只有一个 18px 图标 + 单元格左右 padding 24px（见 `document/styles/tables.scss`），
 * 56 留了 14px 余量给「选中态描边 / 不同字号」。
 *
 * ⚠️ 这一列**必须窄**：它是新增列，宽度是从操作列（♥️ 所在那列）嘴里抢来的。
 */
export const LIKED_PLATFORM_COLUMN_SIZE = 56;

/**
 * 当前列表要不要挂「平台」列（直接复用纯函数，便于单测）。
 *
 * @param sheetId 当前歌单 id
 * @returns 是否挂载（只有「我喜欢」为 `true`）
 */
export const shouldAttachLikedPlatformColumn = shouldShowLikedSourceColumn;

/** 造列时的可配置项 */
export interface ICreateLikedPlatformColumnOptions {
    /** 表头文案（已本地化） */
    headerLabel: string;
    /**
     * 平台 key → 展示名（tooltip 用，已本地化）。
     *
     * `md` 由本组件固定成品牌名，不走 i18n（MeloDock 不需要翻译）。
     */
    labelOf: (platform: string) => string;
}

/**
 * 单元格：一个平台图标 + tooltip。
 *
 * @param props `platform` = 归一后的取值（`wy` / … / `md`），`label` = tooltip
 * @returns 图标元素
 */
function LikedPlatformCell(props: { platform: string; label: string }) {
    const { platform, label } = props;

    /*
     * 全部平台（含 MeloDock）统一走 `PlatformIcon`：它内部对 `md` 用「实色方块 + 68% 白色
     * 字形」渲染，与 wy/tx/kg 的口径完全一致（见 `components/PlatformIcon/index.tsx`）。
     * 不再对 md 单独 `<img logo.png>` —— 那样会与其它平台大小/底色不一致。
     */
    return (
        <span className="sheet-liked-source" title={label} data-source={platform}>
            <PlatformIcon platform={platform} size={18} />
        </span>
    );
}

/**
 * 造「平台」列。
 *
 * @param options 文案
 * @returns `MusicList` 可直接消费的列定义
 */
export function createLikedPlatformColumn(
    options: ICreateLikedPlatformColumnOptions,
): ColumnDef<IMusic.IMusicItem, any> {
    const { headerLabel, labelOf } = options;
    return {
        id: LIKED_PLATFORM_COLUMN_ID,
        header: () => headerLabel,
        size: LIKED_PLATFORM_COLUMN_SIZE,
        enableSorting: false,
        enableResizing: false,
        cell: (info) => {
            const item = info?.row?.original;
            if (!item) {
                return null;
            }
            const platform = resolveLikedSourcePlatform(item, {
                readRecord: getLikedSourcePlatformRecord,
            });
            return (
                <LikedPlatformCell
                    platform={platform}
                    label={platform === LIKE_SOURCE_MD ? "MeloDock" : labelOf(platform)}
                />
            );
        },
    } as ColumnDef<IMusic.IMusicItem, any>;
}