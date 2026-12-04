import { FAVORITE_SHEET_ID, localPluginName } from "@/common/constant";
import { i18n } from "@/shared/i18n/renderer";

export default {
    /**
     * 「我喜欢」的**唯一主键**。
     *
     * 必须引用 {@link FAVORITE_SHEET_ID} 而不是写字面量 `"favorite"`：这个 id 被多处
     * 用来判断「当前是不是『我喜欢』」（例如 `sheet-exists.ts` 的
     * `resolveRemoveMusicTarget` 决定批量移除要不要同步取消平台收藏）。两处各写一份
     * 字面量时，改一处不改另一处就会让那条分流**静默退回通用删歌**，而且测试全绿
     * （用例传的是常量，永远匹配常量）。
     *
     * ⚠️ 注意下面 `type: "favorite"` 是**另一个字段**（`SheetType` 语义），与 id 恰好同值，
     * 但**不要**把它也换成这个常量 —— 类型枚举跟 id 是两套口径。
     */
    id: FAVORITE_SHEET_ID,
    title: i18n.t("media.default_favorite_sheet_name"),
    platform: localPluginName,
    musicList: [],
    $$sortIndex: -1,
    $sortIndex: -1,
    /** 「我喜欢」是唯一的 favorite 歌单，不可删除（T04 数据模型 v3） */
    type: "favorite",
} as IMusic.IMusicSheetItem & { $$sortIndex: number; $sortIndex: number };
