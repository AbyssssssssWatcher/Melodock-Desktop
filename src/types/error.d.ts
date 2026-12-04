/**
 * 统一错误模型（全局类型，`src/types` 下所有 .d.ts 均被 tsconfig include）
 *
 * 设计要点：
 * 1. 错误码段位见 docs/ARCHITECTURE.md §11「错误码分段」；
 * 2. 跨 IPC 传递时**不能直接传 Error**（结构化克隆会丢 `code`/`detail`），
 *    必须用 `serializeError / deserializeError`（`@shared/utils/error`）；
 * 3. `detail` 保留平台/脚本原始错误码，供 UI「复制错误详情」与排查使用。
 */

/** 落雪音源（1xxx，见 ARCHITECTURE §3.9） */
declare type WjLxErrorCode =
    | "WJ-1001" // 脚本语法错 / 执行异常
    | "WJ-1002" // 脚本 inited 超时
    | "WJ-1003" // 脚本 status=false 或无可用源
    | "WJ-1004" // musicUrl 返回空
    | "WJ-1005" // action 未注册
    | "WJ-1006" // 音质档位不可用
    | "WJ-1007" // lx.request 失败
    | "WJ-1008" // 白名单拦截（沙箱禁止的操作）;

/** 歌单解析/同步（2xxx） */
declare type WjSheetErrorCode =
    | "WJ-2001" // 链接无法识别
    | "WJ-2002" // 解析失败（接口异常）
    | "WJ-2003" // 结果为空
    | "WJ-2004" // 平台暂不支持（汽水用它）
    | "WJ-2005" // 短链展开失败（T11）；订阅同步失败（T15）也复用它 —— 语义统一为「拿不到最终地址」
    | "WJ-2006"; // 无可播放音源

/** 聚合（3xxx） */
declare type WjAggregateErrorCode =
    | "WJ-3001" // 部分源失败
    | "WJ-3002"; // 全部源失败

/** 回响（4xxx） */
declare type WjEchoErrorCode = "WJ-4001"; // 无数据

/** 主色/渲染（5xxx） */
declare type WjRenderErrorCode = "WJ-5001"; // 封面取色失败（静默，用默认渐变）

/** 平台账号（6xxx，P0-D） */
declare type WjAccountErrorCode =
    | "WJ-6001" // 二维码获取失败
    | "WJ-6002" // 二维码已过期
    | "WJ-6003" // 登录被拒绝
    | "WJ-6004" // 风控 / 请求频繁
    | "WJ-6005" // 登录态已失效
    | "WJ-6006" // 凭证解密失败
    | "WJ-6007"; // 本机不支持安全存储

/** 推荐（7xxx，P0-D） */
declare type WjRecommendErrorCode =
    | "WJ-7001" // 未登录
    | "WJ-7002" // 推荐获取失败
    | "WJ-7003" // 无启用推荐源
    | "WJ-7004"; // 推荐队列为空

/** AI（8xxx，P2） */
declare type WjAiErrorCode =
    | "WJ-8001" // 未配置
    | "WJ-8002" // 地址不通
    | "WJ-8003" // Key 无效
    | "WJ-8004" // 模型不存在
    | "WJ-8005"; // 超时 / 中断

/** 全部错误码 */
declare type WjErrorCode =
    | WjLxErrorCode
    | WjSheetErrorCode
    | WjAggregateErrorCode
    | WjEchoErrorCode
    | WjRenderErrorCode
    | WjAccountErrorCode
    | WjRecommendErrorCode
    | WjAiErrorCode;

/** 应用内统一错误对象（禁止跨 IPC 直接传 Error） */
declare interface IWjError {
    /** 统一错误码 */
    code: WjErrorCode;
    /** 面向用户的中文提示 */
    message: string;
    /** 平台/脚本原始错误码或附加信息（可复制给开发者） */
    detail?: string;
}

/** 错误对象的可序列化形态（跨 IPC / 落日志用） */
declare interface ISerializedWjError {
    name: string;
    message: string;
    code?: WjErrorCode;
    detail?: string;
    stack?: string;
}
