/**
 * @file src/shared/platform-adapter/main/wy-weapi.ts
 * @description
 * 网易云 weapi 参数加密（供账号级接口使用：用户歌单 / 我喜欢的 / 电台 / 私人 FM）。
 *
 * ## 为什么需要它
 *
 * MD 现有 wy 适配器全部走明文 `/api/v3|v6`（见 `wy.ts` 顶部）。真机实测（2026-11-17）：
 * 明文 `/api/v3/user/playlist`、`/api/v1/dj/recommend/entrance`、`/api/personal/fm`
 * 一律回 `code:404`；同样的参数改走 `/weapi/*` + 下述加密则全部 `code:200`。
 * 所以账号级 5 分类必须走 weapi，本模块就是这段加密。
 *
 * ## 算法（与社区标准 @neteasecloudmusicapienhanced/api 逐字节对齐）
 *
 * ```
 * text   = JSON.stringify(params)
 * secret = 16 位随机 [a-zA-Z0-9]
 * params = AES-CBC(AES-CBC(text, presetKey, iv), secret, iv)   // 两层，均 base64
 * encSecKey = RSA-PKCS1-v1_5(reverse(secret), publicKey)        // hex
 * ```
 *
 * 两层 AES 都固定 `iv = "0102030405060708"`，密钥 `presetKey = "0CoJUm6Qyw8W8jud"`；
 * RSA 用网易云公开的 1024-bit 公钥（不是秘密，客户端里硬编码）。
 *
 * ## 为什么用 node:crypto 而非新增依赖
 *
 * `crypto-js` 已在 `package.json`，但 AES-CBC 用 node 内置 `createCipheriv` 更直接；
 * RSA 用 `publicEncrypt` + `constants.RSA_PKCS1_PADDING`。两者都是 Node 标准库，
 * 不引入 `node-forge` 等新依赖。PKCS#7 由 node 自动处理（AES block=16）。
 */
import { createCipheriv, publicEncrypt, randomBytes, constants as cryptoConstants } from "node:crypto";

/** weapi 固定 IV */
const IV = Buffer.from("0102030405060708", "utf8");

/** weapi 预设密钥（第一层 AES） */
const PRESET_KEY = Buffer.from("0CoJUm6Qyw8W8jud", "utf8");

/** 第二层随机密钥的字符集 */
const BASE62 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** 网易云客户端硬编码的 1024-bit RSA 公钥（PEM），用于加密 encSecKey */
const RSA_PUBLIC_KEY =
    "-----BEGIN PUBLIC KEY-----\n" +
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB\n" +
    "-----END PUBLIC KEY-----";

/** AES-CBC 加密一层，返回 base64 */
function aesCbcBase64(text: string, key: Buffer): string {
    const cipher = createCipheriv("aes-128-cbc", key, IV);
    const encrypted = Buffer.concat([cipher.update(Buffer.from(text, "utf8")), cipher.final()]);
    return encrypted.toString("base64");
}

/** 生成 16 位随机 base62 密钥 */
function randomSecretKey(): string {
    const bytes = randomBytes(16);
    let key = "";
    for (let i = 0; i < 16; i += 1) {
        key += BASE62[bytes[i] % BASE62.length];
    }
    return key;
}

/** RSA modulus 字节数（1024-bit = 128 字节） */
const RSA_BLOCK_SIZE = 128;

/**
 * 可注入 secret 的加密核心（导出仅供单测用固定 secret 验证算法自洽）。
 *
 * 生产代码请用 {@link weapi}（每次随机 secret）。
 *
 * @param params 明文参数
 * @param secret 16 位密钥；省略时随机
 */
export function weapiWithSecret(
    params: Record<string, unknown>,
    secret: string = randomSecretKey(),
): { params: string; encSecKey: string } {
    const text = JSON.stringify(params);
    const first = aesCbcBase64(text, PRESET_KEY);
    const encryptedParams = aesCbcBase64(first, Buffer.from(secret, "utf8"));

    /**
     * encSecKey 用 **raw RSA（无 padding）**，这是网易云的历史约定：
     * 社区库 forge 走 `publicKey.encrypt(str, 'NONE')`，其中 `'NONE'` 的 encode 是恒等函数
     * （见 node-forge `rsa.js`：`{ encode: (e) => e }`），等价于把 16 字节 secret 当作大整数直接幂模。
     * 注意**不是**标准 PKCS#1 v1.5 —— 用 node 的 `RSA_PKCS1_PADDING` 会算出完全不同且被拒的密文（实测）。
     * node 的 `RSA_NO_PADDING` 要求输入正好 128 字节，所以把 16 字节数据**左侧补零**到 128 字节。
     */
    const reversed = Buffer.from(secret.split("").reverse().join(""), "utf8");
    const padded = Buffer.alloc(RSA_BLOCK_SIZE);
    reversed.copy(padded, RSA_BLOCK_SIZE - reversed.length);
    const encSecKey = publicEncrypt(
        { key: RSA_PUBLIC_KEY, padding: cryptoConstants.RSA_NO_PADDING },
        padded,
    ).toString("hex");
    return { params: encryptedParams, encSecKey };
}

/**
 * 把普通参数对象加密成 weapi 的 `params` + `encSecKey`。
 *
 * @param params 明文参数对象（会被 `JSON.stringify`）
 * @returns `{ params, encSecKey }`，直接 `application/x-www-form-urlencoded` POST
 */
export function weapi(params: Record<string, unknown>): { params: string; encSecKey: string } {
    return weapiWithSecret(params);
}
