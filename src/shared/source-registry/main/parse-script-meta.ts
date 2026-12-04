/**
 * 解析落雪音源脚本的元信息
 *
 * 脚本作者把名称、作者、版本写在文件头的 JSDoc 注释里，形如：
 *
 * ```
 * /**
 *  * @name 星海音乐源
 *  * @author 万去了了 / 科学大魔王
 *  * @version 3.2.15
 *  ```
 *
 * 落雪的 `inited` 事件里只有 `sources`，没有这些字段，
 * 所以只能从源码里提取——这也是其他客户端显示「脚本名」的来源。
 */

/** 脚本元信息 */
export interface IScriptMeta {
    /** 展示名 */
    name?: string;
    /** 作者 */
    author?: string;
    /** 版本 */
    version?: string;
    /** 脚本内声明的更新检查地址 */
    updateUrl?: string;
    /** 作者写的介绍（@description 或多行注释正文） */
    description?: string;
}

/**
 * 从脚本源码里提取 JSDoc 元信息。
 *
 * 只扫代码**前 4KB**：元信息一定在文件头，
 * 全量扫大文件没必要，也避免误命中正文里的字符串。
 *
 * @param code 脚本源码
 * @returns 解析到的元信息（缺哪个就没有哪个）
 */
export function parseScriptMeta(code: string): IScriptMeta {
    const head = code.slice(0, 4096);
    const meta: IScriptMeta = {};

    /**
     * 取某个 tag 的值。
     *
     * 支持 `@name xxx`、`@name: xxx` 两种写法，
     * 值取到行尾（作者名里常带空格，不能按空格切）。
     */
    const pick = (tag: string): string | undefined => {
        const pattern = new RegExp(`@${tag}\\s*:?\\s*(.+)`, "i");
        const match = head.match(pattern);
        if (!match) {
            return undefined;
        }
        const value = match[1]
            .replace(/\*\/\s*$/, "")
            .replace(/^\*+\s*/, "")
            .trim();
        return value || undefined;
    };

    /**
     * 取某个 tag 的值 + 它的续行。
     *
     * 作者经常把介绍写成两段：
     *
     * ```
     * @description 每天都要开心哦,无论如何...
     * 1004342496←有bug就说或者催更
     * ```
     *
     * 只取首行会把后半句丢掉，所以这里继续往下吃，直到遇到空行、
     * 下一个 `@tag` 或注释结束 —— 但最多再吃 2 行，避免把 changelog 拖进来。
     */
    const pickMulti = (tag: string): string | undefined => {
        const pattern = new RegExp(`@${tag}[ \\t]*:?[ \\t]*([^\\r\\n]*)`, "i");
        const match = pattern.exec(head);
        if (!match) {
            return undefined;
        }
        const parts: string[] = [];
        const first = match[1].replace(/\*\/\s*$/, "").replace(/^\*+\s*/, "").trim();
        if (first) {
            parts.push(first);
        }
        const tail = head.slice(match.index + match[0].length).split(/\r?\n/).slice(1);
        for (const raw of tail) {
            // 先摘掉行尾的 `*/`：注释块结束行是 ` */`，不去掉会被当成一个 "/" 拼进正文
            const line = raw
                .replace(/\*\/\s*$/, "")
                .replace(/^\s*\*+\s?/, "")
                .trim();
            if (!line || line.startsWith("@") || line === "/") {
                break;
            }
            // 去掉行尾注释符后仍像代码的，说明注释块已经结束
            if (/^(const|let|var|function|if|return|\/\/)/.test(line)) {
                break;
            }
            parts.push(line);
            if (parts.length >= 3) {
                break;
            }
        }
        const value = parts.join(" ").trim();
        return value || undefined;
    };

    meta.name = pick("name");
    meta.author = pick("author");
    meta.version = pick("version");
    // 各家脚本写法不一：标准是 @description，也有 @describe。
    meta.description = pickMulti("description") ?? pickMulti("describe");

    // 没写 @description 时，退而取注释块里第一段正文。
    // 很多脚本的头部会先写一句介绍，再跟 @name / @version 这些 tag，
    // 那一句就是作者想展示的说明。
    if (!meta.description) {
        const bodyMatch = head.match(/\/\*\*([\s\S]*?)\*\//);
        if (bodyMatch) {
            const lines = bodyMatch[1]
                .split(/\r?\n/)
                .map((line) => line.replace(/^\s*\*\s?/, "").trim())
                .filter((line) => line && !line.startsWith("@"));
            // 只取第一段（遇到空行就停），避免把 changelog 全塞进来
            const first = [];
            for (const line of lines) {
                if (!line) {
                    break;
                }
                first.push(line);
                if (first.length >= 2) {
                    break;
                }
            }
            if (first.length) {
                meta.description = first.join(" ");
            }
        }
    }

    // 有些脚本把更新地址也写在注释里。
    // 各家 tag 名不统一：@updateUrl / @update_url / @homepage / @link 都见过。
    const urlMatch = head.match(
        /@(?:update_?url|homepage|link)\s*:?\s*(https?:\/\/\S+)/i,
    );
    if (urlMatch) {
        meta.updateUrl = urlMatch[1].replace(/[*\s]+$/, "");
    }

    return meta;
}
