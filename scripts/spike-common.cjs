"use strict";
/**
 * spike-common.cjs — T03 spike 共用工具
 *
 * 设计约束（来自 TASKS.md T03 与 ARCHITECTURE.md §4）：
 *  1. 只用 Node 内置模块（http/https/zlib/fs/path），保证 `node xxx.cjs` 可直接跑；
 *  2. 二维码 PNG 由本地渲染（绝不把 unikey/qrsig 发给第三方 QR 服务，隐私红线）；
 *  3. cookie 只在本地内存与 `.spike-state/` 之间流动，日志一律脱敏。
 *
 * 唯一可选依赖：`qrcode-generator`（~10KB，MIT，ARCHITECTURE.md §4.3 已批准）。
 * 缺失时降级为「终端打印 URL + 提示手动打开」，不抛错。
 */

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const zlib = require("zlib");
const { URL } = require("url");

/** mf-desktop 根目录 */
const MF_ROOT = path.resolve(__dirname, "..");
/** 仓库根目录（music-free） */
const PROJECT_ROOT = path.resolve(MF_ROOT, "..");
/** 报告与产物目录 */
const DOCS_DIR = path.join(PROJECT_ROOT, "docs");
/** 运行时状态目录（含 cookie，已在 .gitignore 中排除） */
const STATE_DIR = path.join(MF_ROOT, ".spike-state");

/** 桌面 Chrome UA：与 ELECTRON 内置 UA 接近，减少风控概率 */
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** iPhone UA：tx 移动端入口用 */
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

/** 统一前缀日志 */
function log(scope, ...args) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}][${scope}]`, ...args);
}

function section(title) {
  const line = "=".repeat(Math.max(8, 64 - title.length));
  console.log(`\n--- ${title} ${line}`);
}

function ok(msg) {
  console.log(`  \u2713 ${msg}`);
}

function warn(msg) {
  console.log(`  ! ${msg}`);
}

function fail(msg) {
  console.log(`  \u2717 ${msg}`);
}

// ---------------------------------------------------------------------------
// 文件 / 目录
// ---------------------------------------------------------------------------

/** 递归创建目录 */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** 读 JSON，失败返回 fallback（永不抛错） */
function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const text = fs.readFileSync(filePath, "utf8");
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch (err) {
    warn(`读取 ${path.basename(filePath)} 失败：${err.message}`);
    return fallback;
  }
}

/** 写 JSON（自动建目录），权限 0600 因为可能含凭证 */
function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  return filePath;
}

/** 写文本 */
function writeText(filePath, text) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

/** 写二进制 */
function writeBinary(filePath, buf) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, buf, { mode: 0o600 });
  return filePath;
}

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/**
 * 脱敏单个值：只暴露前 3 位 + 长度。
 * @param {string} value
 * @returns {string}
 */
function maskValue(value) {
  const str = String(value == null ? "" : value);
  if (!str) return "(空)";
  if (str.length <= 3) return `***（长度 ${str.length}）`;
  return `${str.slice(0, 3)}***（长度 ${str.length}）`;
}

/**
 * 脱敏整条 cookie：只列 cookie 名与各自长度，绝不输出值。
 * 输出样例：`MUSIC_U=***（长度 312）; __csrf=***（长度 18）[共 2 项 / 334 字符]`
 * @param {string} cookieString
 * @returns {string}
 */
function describeCookie(cookieString) {
  const str = String(cookieString || "");
  if (!str.trim()) return "(无 cookie)";
  const parts = str
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      const name = idx === -1 ? pair : pair.slice(0, idx);
      const value = idx === -1 ? "" : pair.slice(idx + 1);
      return `${name}=***（长度 ${value.length}）`;
    });
  return `${parts.join("; ")} [共 ${parts.length} 项 / ${str.length} 字符]`;
}

/**
 * 从 cookie 串里取某个字段（不打印值）。
 * @param {string} cookieString
 * @param {string} name
 * @returns {string}
 */
function getCookieValue(cookieString, name) {
  const str = String(cookieString || "");
  const re = new RegExp(`(?:^|;\\s*)${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=([^;]*)`);
  const m = re.exec(str);
  return m ? m[1] : "";
}

// ---------------------------------------------------------------------------
// Cookie jar
// ---------------------------------------------------------------------------

/**
 * 轻量 cookie jar：按 host 作用域保存，支持 Domain 属性与跨子域匹配。
 * 只服务 spike，不追求完整 RFC 6265（忽略 Path/Expires 的过期判断）。
 */
class CookieJar {
  constructor() {
    /** @type {Map<string, {name: string, value: string, domain: string, hostOnly: boolean, path: string}>} */
    this.store = new Map();
  }

  /** key 规则：`${domain}|${name}`，同名不同域互不覆盖 */
  _key(domain, name) {
    return `${domain}|${name}`;
  }

  /**
   * 吃进 Set-Cookie 数组。
   * @param {string[]|string|undefined} setCookie
   * @param {string} defaultHost 没有 Domain 属性时的宿主
   */
  addSetCookie(setCookie, defaultHost) {
    if (!setCookie) return;
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const raw of list) {
      if (!raw || typeof raw !== "string") continue;
      const segments = raw.split(";");
      const first = segments[0].trim();
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      let domain = "";
      let hostOnly = true;
      let cookiePath = "/";
      for (let i = 1; i < segments.length; i += 1) {
        const seg = segments[i].trim();
        const low = seg.toLowerCase();
        if (low.startsWith("domain=")) {
          domain = seg.slice(7).trim().replace(/^\./, "");
          hostOnly = false;
        } else if (low.startsWith("path=")) {
          cookiePath = seg.slice(5).trim() || "/";
        }
      }
      const effectiveDomain = domain || String(defaultHost || "").toLowerCase();
      if (!effectiveDomain) continue;
      this.store.set(this._key(effectiveDomain, name), {
        name,
        value,
        domain: effectiveDomain,
        hostOnly,
        path: cookiePath,
      });
    }
  }

  /**
   * 是否 A 域匹配 B 域（B 可能是父域）
   * @param {string} host
   * @param {string} domain
   * @param {boolean} hostOnly
   */
  static _matches(host, domain, hostOnly) {
    const h = String(host || "").toLowerCase();
    const d = String(domain || "").toLowerCase();
    if (!h || !d) return false;
    if (hostOnly) return h === d;
    return h === d || h.endsWith(`.${d}`);
  }

  /**
   * 生成某个 host 的 Cookie 头值。
   * @param {string} host
   * @returns {string}
   */
  headerFor(host) {
    const pairs = [];
    for (const item of this.store.values()) {
      if (CookieJar._matches(host, item.domain, item.hostOnly)) {
        pairs.push(`${item.name}=${item.value}`);
      }
    }
    return pairs.join("; ");
  }

  /**
   * 合并手工塞入的 cookie 串（例如 state 里存的初始 cookie）。
   * @param {string} cookieString
   * @param {string} host
   */
  addCookieString(cookieString, host) {
    const str = String(cookieString || "");
    if (!str.trim()) return;
    for (const pair of str.split(";")) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const name = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      this.store.set(this._key(String(host).toLowerCase(), name), {
        name,
        value,
        domain: String(host).toLowerCase(),
        hostOnly: true,
        path: "/",
      });
    }
  }

  /** 该 host 可见的所有 cookie，拼成 `k=v; k2=v2` */
  toString(host) {
    return this.headerFor(host);
  }

  /** 该 host 可见的 cookie 名列表（安全打印用） */
  namesFor(host) {
    const out = [];
    for (const item of this.store.values()) {
      if (CookieJar._matches(host, item.domain, item.hostOnly)) out.push(item.name);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * 发一个请求（可选跟随重定向、可选带 cookie jar）。
 *
 * @param {object} opts
 * @param {string} opts.url
 * @param {"GET"|"POST"|"HEAD"} [opts.method]
 * @param {Record<string,string>} [opts.headers]
 * @param {string|Buffer} [opts.body]
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.followRedirects]
 * @param {number} [opts.maxRedirects]
 * @param {CookieJar} [opts.jar] 自动写入 Set-Cookie / 自动读取 Cookie
 * @param {boolean} [opts.binary] 不把 body 转成字符串（二维码 PNG 用）
 * @returns {Promise<{status:number, headers:Record<string,any>, bodyBuf:Buffer, body:string, finalUrl:string, redirects:string[]}>}
 */
function request(opts) {
  const {
    url,
    method = "GET",
    headers = {},
    body = null,
    timeoutMs = 20000,
    followRedirects = false,
    maxRedirects = 10,
    jar = null,
    binary = false,
  } = opts;

  return new Promise((resolve, reject) => {
    let current;
    try {
      current = new URL(url);
    } catch (err) {
      reject(new Error(`非法 URL: ${url}`));
      return;
    }
    const redirects = [];

    const sendOnce = (targetUrl, hopsLeft) => {
      const parsed = new URL(targetUrl);
      const isHttps = parsed.protocol === "https:";
      const mod = isHttps ? https : http;
      const finalHeaders = Object.assign({}, headers);
      if (jar) {
        const cookieHeader = jar.headerFor(parsed.hostname);
        if (cookieHeader) finalHeaders.Cookie = cookieHeader;
      }
      if (body != null && finalHeaders["Content-Length"] == null) {
        finalHeaders["Content-Length"] = Buffer.byteLength(body);
      }

      const req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: finalHeaders,
        },
        (res) => {
          if (jar) jar.addSetCookie(res.headers["set-cookie"], parsed.hostname);
          const status = res.statusCode || 0;
          const location = res.headers.location;
          if (followRedirects && location && status >= 300 && status < 400 && hopsLeft > 0) {
            res.resume();
            let nextUrl;
            try {
              nextUrl = new URL(location, targetUrl).toString();
            } catch (err) {
              reject(new Error(`重定向 Location 非法: ${location}`));
              return;
            }
            redirects.push(nextUrl);
            sendOnce(nextUrl, hopsLeft - 1);
            return;
          }
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const bodyBuf = Buffer.concat(chunks);
            resolve({
              status,
              headers: res.headers,
              bodyBuf,
              body: binary ? bodyBuf.toString("latin1") : bodyBuf.toString("utf8"),
              finalUrl: targetUrl,
              redirects,
            });
          });
        }
      );

      req.on("error", (err) => reject(err));
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`请求超时（${timeoutMs}ms）: ${targetUrl}`));
      });
      if (body != null) req.write(body);
      req.end();
    };

    sendOnce(current.toString(), maxRedirects);
  });
}

/**
 * 安全的 JSON 解析：失败返回 `{__parseError, raw}`，不抛错。
 * @param {string} text
 * @returns {any}
 */
function parseJsonLoose(text) {
  const str = String(text || "");
  try {
    return JSON.parse(str);
  } catch (err) {
    // 兼容 JSONP：`callback({...})`
    const m = /^[^(]*\(([\s\S]*)\)\s*;?\s*$/.exec(str.trim());
    if (m) {
      try {
        return JSON.parse(m[1]);
      } catch (err2) {
        /* fallthrough */
      }
    }
    return { __parseError: err.message, raw: str.slice(0, 500) };
  }
}

// ---------------------------------------------------------------------------
// tx 专用：hash33 / ptuiCB 解析
// ---------------------------------------------------------------------------

/**
 * QQ 登录体系经典的 hash33（用于 ptqrtoken）。
 * h = 0; for c in str: h = (h << 5) + h + ord(c); return h & 0x7fffffff
 * @param {string} str
 * @returns {number}
 */
function hash33(str) {
  let h = 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i += 1) {
    h = (h << 5) + h + s.charCodeAt(i);
    // 保持在 32 位整数范围内，避免精度丢失
    h &= 0xffffffff;
  }
  return h & 0x7fffffff;
}

/**
 * 解析 ptuiCB('66','0','','0','二维码未失效。', '')
 * @param {string} text
 * @returns {{code:string, inner:string, jumpUrl:string, display:string, message:string, nickname:string, raw:string}|null}
 */
function parsePtuiCB(text) {
  const str = String(text || "");
  const re = /ptuiCB\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*\)/;
  const m = re.exec(str);
  if (!m) return null;
  return {
    code: m[1],
    inner: m[2],
    jumpUrl: m[3],
    display: m[4],
    message: m[5],
    nickname: m[6],
    raw: str.slice(0, 400),
  };
}

/**
 * 从 cookie 串或 URL 中提取 uin（去掉前导 o 与前导 0）。
 * @param {string} cookieString
 * @param {string} [jumpUrl]
 * @returns {string}
 */
function extractUin(cookieString, jumpUrl = "") {
  const rawUin =
    getCookieValue(cookieString, "uin") ||
    getCookieValue(cookieString, "p_uin") ||
    getCookieValue(cookieString, "wxuin") ||
    "";
  if (rawUin) return normalizeUin(rawUin);
  const m = /[?&]uin=([^&]+)/.exec(String(jumpUrl || ""));
  if (m) return normalizeUin(decodeURIComponent(m[1]));
  return "";
}

/**
 * 归一化 uin：`o0123456789` → `123456789`
 * @param {string} value
 * @returns {string}
 */
function normalizeUin(value) {
  let v = String(value || "").replace(/^o/, "").replace(/^0+/, "");
  return v;
}

// ---------------------------------------------------------------------------
// PNG 编码（1 通道 8bit 灰度，零依赖）
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** CRC32 查表（PNG chunk 校验用） */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

/**
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

/**
 * @param {string} type 4 字符 chunk 类型
 * @param {Buffer} data
 * @returns {Buffer}
 */
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * 把灰度像素缓冲编码为 PNG。
 * @param {number} width
 * @param {number} height
 * @param {Buffer} pixels width*height，每字节 0(黑)~255(白)
 * @returns {Buffer}
 */
function encodeGrayscalePng(width, height, pixels) {
  const stride = width + 1; // 每行前置 1 字节 filter type
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter: None
    pixels.copy(raw, y * stride + 1, y * width, y * width + width);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 二维码
// ---------------------------------------------------------------------------

/**
 * 尝试加载 qrcode-generator；缺失返回 null（调用方降级）。
 *
 * 优先用 scripts/vendor/ 里的副本：spike 期间 node_modules 可能被其他任务
 * 的 npm install 清掉（本仓库确实发生过），vendored 副本免疫这种抖动。
 * @returns {((typeNumber:number, ecLevel:string)=>any)|null}
 */
function loadQrLib() {
  const candidates = [
    path.join(__dirname, "vendor", "qrcode-generator.js"),
    "qrcode-generator",
    path.join(MF_ROOT, "node_modules", "qrcode-generator", "qrcode.js"),
  ];
  for (const id of candidates) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const mod = require(id);
      const factory = typeof mod === "function" ? mod : mod.qrcode;
      if (typeof factory === "function") return factory;
    } catch (err) {
      /* try next */
    }
  }
  return null;
}

/**
 * 生成二维码模块矩阵。
 * @param {string} text
 * @param {"L"|"M"|"Q"|"H"} [ecLevel]
 * @returns {{count:number, isDark:(r:number,c:number)=>boolean}|null}
 */
function buildQrMatrix(text, ecLevel = "M") {
  const factory = loadQrLib();
  if (!factory) return null;
  try {
    // typeNumber 0 = 自动选择最小版本
    const qr = factory(0, ecLevel);
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    return {
      count,
      isDark: (row, col) => qr.isDark(row, col),
    };
  } catch (err) {
    warn(`二维码生成失败：${err.message}`);
    return null;
  }
}

/**
 * 把文本渲染成二维码 PNG 并落盘。
 * @param {string} text
 * @param {string} filePath
 * @param {{scale?:number, margin?:number, ecLevel?:string}} [opts]
 * @returns {{ok:boolean, path?:string, reason?:string, matrix?:object}}
 */
function writeQrPng(text, filePath, opts = {}) {
  const { scale = 8, margin = 4, ecLevel = "M" } = opts;
  const matrix = buildQrMatrix(text, ecLevel);
  if (!matrix) {
    return { ok: false, reason: "缺少 qrcode-generator 依赖（npm i -D qrcode-generator）" };
  }
  const modules = matrix.count;
  const size = (modules + margin * 2) * scale;
  const pixels = Buffer.alloc(size * size, 0xff); // 全白
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (!matrix.isDark(row, col)) continue;
      const x0 = (col + margin) * scale;
      const y0 = (row + margin) * scale;
      for (let dy = 0; dy < scale; dy += 1) {
        const offset = (y0 + dy) * size + x0;
        pixels.fill(0x00, offset, offset + scale);
      }
    }
  }
  const png = encodeGrayscalePng(size, size, pixels);
  writeBinary(filePath, png);
  return { ok: true, path: filePath, matrix, size };
}

/**
 * 终端渲染二维码（半块字符，无依赖；方便无 GUI 环境核对）。
 * @param {{count:number, isDark:(r:number,c:number)=>boolean}} matrix
 * @returns {string}
 */
function renderTerminalQr(matrix) {
  if (!matrix) return "";
  const n = matrix.count;
  const pad = 1;
  const lines = [];
  // 上边距
  for (let i = 0; i < pad; i += 1) lines.push("  ".repeat(n + pad * 2));
  for (let row = 0; row < n; row += 2) {
    let line = "  ".repeat(pad);
    for (let col = 0; col < n; col += 1) {
      const top = matrix.isDark(row, col);
      const bottom = row + 1 < n ? matrix.isDark(row + 1, col) : false;
      if (top && bottom) line += "\u2588\u2588";
      else if (top) line += "\u2580\u2580";
      else if (bottom) line += "\u2584\u2584";
      else line += "  ";
    }
    line += "  ".repeat(pad);
    lines.push(line);
  }
  for (let i = 0; i < pad; i += 1) lines.push("  ".repeat(n + pad * 2));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

/**
 * 极简 argv 解析：`--step=qr --interval=1200 --flag`
 * @param {string[]} argv 通常传 process.argv.slice(2)
 * @returns {{_: string[]} & Record<string, string|boolean>}
 */
function parseArgs(argv) {
  /** @type {any} */
  const out = { _: [] };
  for (const item of argv) {
    if (item.startsWith("--")) {
      const eq = item.indexOf("=");
      if (eq === -1) {
        out[item.slice(2)] = true;
      } else {
        out[item.slice(2, eq)] = item.slice(eq + 1);
      }
    } else {
      out._.push(item);
    }
  }
  return out;
}

/**
 * 取数值参数并带默认值。
 * @param {any} raw
 * @param {number} fallback
 * @returns {number}
 */
function toNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

module.exports = {
  MF_ROOT,
  PROJECT_ROOT,
  DOCS_DIR,
  STATE_DIR,
  DESKTOP_UA,
  MOBILE_UA,
  log,
  section,
  ok,
  warn,
  fail,
  ensureDir,
  readJsonSafe,
  writeJson,
  writeText,
  writeBinary,
  maskValue,
  describeCookie,
  getCookieValue,
  CookieJar,
  request,
  parseJsonLoose,
  hash33,
  parsePtuiCB,
  extractUin,
  normalizeUin,
  encodeGrayscalePng,
  buildQrMatrix,
  writeQrPng,
  renderTerminalQr,
  parseArgs,
  toNumber,
};
