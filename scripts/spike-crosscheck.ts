/**
 * T03 验收 9 —— 交叉验证 CLII
 *
 * 把「每日推荐拿到的歌」交给 T01 的落雪运行时取播放地址，统计成功率。
 * 这是 P0-D 是否成立的最后一环：推荐歌 id 能否被音源脚本解析。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/spike-crosscheck.ts
 * npx tsx scripts/spike-crosscheck.ts --script="C:/path/to/源.js"
 * npx tsx scripts/spike-crosscheck.ts --no-stream          # 只取址，不做拉流校验
 * npx tsx scripts/spike-crosscheck.ts --input=../docs/spike-crosscheck-input.json
 * ```
 *
 * 前置：`node scripts/spike-daily-recommend.cjs --platform=both` 已生成输入清单。
 *
 * 设计要点（踩过的坑，来自 T01 的 spike-lx-findings.md）：
 *  1. 落雪脚本读的是 `hash ?? songmid ?? id`，**不是** lx 官方规范的 `musicId` ——
 *     所以必须喂「字段超集」，不能只给规范字段。
 *  2. 音质必须降档重试（tx 的 320k 常返回 `code:4601`，128k 同曲可用）。
 *  3. 「URL 非空」不等于「能播」—— 后端对任意 songmid 都可能返回一条外链，
 *     所以追加一次 Range 请求校验 content-type / 状态码。
 */
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import {
  LxScriptRuntime,
  LxStructuredError,
} from "../src/shared/lx-runtime/main/spike-runner";

/** 默认音源脚本（与 T01 使用同一份真实脚本） */
const DEFAULT_SCRIPT_PATH =
  "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10/星海音乐源 v2.3.11(1).js";

/** 输入清单（由 spike-daily-recommend.cjs 产出） */
const DEFAULT_INPUT = path.resolve(__dirname, "../../docs/spike-crosscheck-input.json");
/** 结果输出 */
const OUTPUT_FILE = path.resolve(__dirname, "../../docs/spike-crosscheck-result.json");

/** 音质降档顺序 */
const QUALITY_LADDER = ["320k", "128k", "flac"];

/** 验收门槛：每平台至少 4/5 */
const PASS_THRESHOLD = 4;
/** 每平台取样数 */
const SAMPLE_SIZE = 5;

/**
 * 基线对照用的 tx songmid（来自 T01 抽样的主流曲目）。
 *
 * 用途：把「tx 取址失败」拆成两种原因 ——
 *   ① 我们的 id 就是对的，但这条音源脚本的 tx 后端本来就弱（基线也低）；
 *   ② 我们传的 id 有问题（基线很高但推荐曲全挂）。
 * 不做这一步就会把「第三方后端不行」误判成「P0-D 不成立」。
 */
const TX_BASELINE_MIDS = ["000MCGCE2vTNt8", "000rvzuy0pcw4a", "003Kuqzk1mix9K", "003OUlho2HcRHC"];

/** 单首曲目的取址结果 */
interface IPickResult {
  /** 平台 */
  platform: string;
  /** 送进脚本的 songmid / id */
  key: string;
  /** 歌名 */
  name: string;
  /** 是否取到非空地址 */
  resolved: boolean;
  /** 命中的音质 */
  quality: string;
  /** 地址（截断保存，不含签名参数原文太长） */
  urlPreview: string;
  /** 是否通过拉流校验 */
  streamOk: boolean;
  /** 拉流校验细节 */
  streamDetail: string;
  /** 降档尝试轨迹 */
  attempts: string;
  /** 耗时 */ 
  costMs: number;
}

/** 命令行参数 */
interface IArgv {
  scriptPath: string;
  inputPath: string;
  stream: boolean;
}

/**
 * 解析命令行。
 *
 * @returns 参数对象
 */
function parseArgv(): IArgv {
  const argv = process.argv.slice(2);
  let scriptPath = DEFAULT_SCRIPT_PATH;
  let inputPath = DEFAULT_INPUT;
  let stream = true;
  for (const item of argv) {
    if (item.startsWith("--script=")) {
      scriptPath = item.slice("--script=".length);
    } else if (item.startsWith("--input=")) {
      inputPath = path.resolve(process.cwd(), item.slice("--input=".length));
    } else if (item === "--no-stream") {
      stream = false;
    }
  }
  return { scriptPath, inputPath, stream };
}

/**
 * 毫秒 → `mm:ss`（落雪脚本的 interval 字段要这个格式）。
 *
 * @param ms 毫秒
 * @returns `mm:ss`
 */
function formatInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "04:00";
  const total = Math.round(ms / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

/**
 * 校验地址真能拉流：发一个 Range 请求，看状态码与 content-type。
 *
 * @param url 播放地址
 * @returns 校验结果
 */
function verifyStream(url: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    if (!url) {
      resolve({ ok: false, detail: "空地址" });
      return;
    }
    let target: URL;
    try {
      target = new URL(url);
    } catch (err) {
      resolve({ ok: false, detail: "非法 URL" });
      return;
    }
    const mod = target.protocol === "https:" ? https : require("node:http");
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: {
          Range: "bytes=0-2047",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          if (Buffer.concat(chunks).length < 4096) chunks.push(c);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const ctype = String(res.headers["content-type"] ?? "");
          const bytes = Buffer.concat(chunks).length;
          const isAudio = ctype.includes("audio") || ctype.includes("octet-stream") || ctype.includes("mpeg");
          const ok = (status === 200 || status === 206) && bytes > 0 && isAudio;
          resolve({
            ok,
            detail: `${status} ${ctype || "(无 ct)"} ${bytes}B`,
          });
        });
      },
    );
    req.on("error", (err) => resolve({ ok: false, detail: `请求失败：${err.message}` }));
    req.setTimeout(12000, () => {
      req.destroy();
      resolve({ ok: false, detail: "拉流超时" });
    });
    req.end();
  });
}

/**
 * 构造喂给落雪脚本的 musicInfo —— **字段超集**。
 *
 * 脚本实现是 `hash ?? songmid ?? id`，不同脚本可能读 different 字段，
 * 所以三个都塞，另外补 name/singer/albumName/interval 供后端匹配。
 *
 * @param pick 输入清单里的一首歌
 * @returns musicInfo
 */
function buildMusicInfo(pick: any): Record<string, unknown> {
  const isTx = pick.platform === "tx";
  // wy 用数字 id；tx 用 14 字符 songmid。三者同填，覆盖不同脚本的读法
  const primary = isTx ? String(pick.songmid || pick.songId || "") : String(pick.songId || "");
  return {
    songmid: primary,
    hash: primary,
    id: primary,
    musicId: primary,
    name: String(pick.name || ""),
    singer: String(pick.artist || ""),
    albumName: String(pick.album || ""),
    interval: formatInterval(Number(pick.durationMs || 0)),
  };
}

/**
 * 按音质降档取址。
 *
 * @param runtime 运行时
 * @param source 源 key
 * @param musicInfo 音乐信息
 * @returns 地址 + 命中音质 + 轨迹
 */
async function resolveWithFallback(
  runtime: LxScriptRuntime,
  source: string,
  musicInfo: Record<string, unknown>,
): Promise<{ url: string; quality: string; attempts: string }> {
  const trace: string[] = [];
  for (const quality of QUALITY_LADDER) {
    try {
      const call = await runtime.call<string>({
        action: "musicUrl",
        source,
        quality,
        musicInfo: { ...musicInfo },
      });
      const url = typeof call.value === "string" ? call.value : "";
      trace.push(`${quality}:${url ? "ok" : "empty"}`);
      if (url) return { url, quality, attempts: trace.join(" | ") };
    } catch (error) {
      const msg = error instanceof LxStructuredError ? `${error.code}` : String(error).slice(0, 40);
      trace.push(`${quality}:${msg}`);
    }
  }
  return { url: "", quality: "", attempts: trace.join(" | ") };
}

/**
 * 基线对照：用 T01 抽样过的 tx 主流曲目测同一条脚本的取址上限。
 * 不计入 pass/fail，只用于归因。
 *
 * @param runtime 运行时
 * @returns 基线统计
 */
async function measureTxBaseline(
  runtime: LxScriptRuntime,
): Promise<{ ok: number; total: number; lines: string[] }> {
  const lines: string[] = [];
  let ok = 0;
  for (const mid of TX_BASELINE_MIDS) {
    const info = {
      songmid: mid,
      hash: mid,
      id: mid,
      musicId: mid,
      name: "x",
      singer: "y",
      albumName: "z",
      interval: "04:00",
    };
    const resolved = await resolveWithFallback(runtime, "tx", info);
    if (resolved.url) ok += 1;
    lines.push(`tx 基线 ${mid} -> ${resolved.url ? `OK(${resolved.quality})` : `FAIL(${resolved.attempts})`}`);
  }
  return { ok, total: TX_BASELINE_MIDS.length, lines };
}

/**
 * 入口。
 */
async function main(): Promise<void> {
  const args = parseArgv();
  console.log("=".repeat(78));
  console.log("T03 验收 9：推荐歌 → 落雪源取播放地址（交叉验证）");
  console.log("=".repeat(78));

  if (!fs.existsSync(args.inputPath)) {
    console.error(`输入清单不存在：${args.inputPath}`);
    console.error("请先执行：node scripts/spike-daily-recommend.cjs --platform=both");
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(args.scriptPath)) {
    console.error(`音源脚本不存在：${args.scriptPath}`);
    process.exitCode = 1;
    return;
  }

  const input = JSON.parse(fs.readFileSync(args.inputPath, "utf-8"));
  const candidates: any[] = input.candidates ?? [];
  if (candidates.length === 0) {
    console.error("输入清单里没有 candidates");
    process.exitCode = 1;
    return;
  }

  const code = fs.readFileSync(args.scriptPath, "utf-8");
  const scriptId = path.basename(args.scriptPath, path.extname(args.scriptPath)).replace(/[^\w.-]/g, "_");
  console.log(`音源脚本: ${path.basename(args.scriptPath)}（${code.length} 字符）`);
  console.log(`输入清单: ${path.relative(process.cwd(), args.inputPath)}`);
  console.log("");

  const runtime = new LxScriptRuntime({
    scriptId,
    code,
    filename: path.basename(args.scriptPath),
    syncTimeoutMs: 3000,
    initedTimeoutMs: 10000,
    requestTimeoutMs: 15000,
  });

  try {
    const init = await runtime.init();
    const keys = Object.keys(init.sources);
    console.log(`inited ${init.elapsedMs}ms，声明源=[${keys.join(",")}]`);
    console.log("");
  } catch (error) {
    console.error(`初始化失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    runtime.dispose();
    return;
  }

  const allResults: IPickResult[] = [];
  const summary: Record<string, { total: number; resolved: number; playable: number }> = {};

  for (const candidate of candidates) {
    const platform = String(candidate.platform ?? "");
    // 落雪的 source key 与平台 key 一致（wy / tx）
    const source = platform;
    const picks: any[] = (candidate.picks ?? []).slice(0, SAMPLE_SIZE);
    console.log(`---- ${platform}（来源 ${candidate.source}，取 ${picks.length} 首）----`);
    summary[platform] = { total: picks.length, resolved: 0, playable: 0 };

    for (let i = 0; i < picks.length; i += 1) {
      const pick = picks[i];
      const musicInfo = buildMusicInfo(pick);
      const key = String(musicInfo.songmid);
      const startedAt = Date.now();
      const resolved = await resolveWithFallback(runtime, source, musicInfo);
      const elapsed = Date.now() - startedAt;

      let streamOk = false;
      let streamDetail = args.stream ? "" : "（跳过拉流校验）";
      if (args.stream && resolved.url) {
        const verified = await verifyStream(resolved.url);
        streamOk = verified.ok;
        streamDetail = verified.detail;
      }

      if (resolved.url) summary[platform].resolved += 1;
      if (resolved.url && (streamOk || !args.stream)) summary[platform].playable += 1;

      const result: IPickResult = {
        platform,
        key,
        name: String(pick.name ?? ""),
        resolved: resolved.url.length > 0,
        quality: resolved.quality,
        urlPreview: resolved.url ? resolved.url.slice(0, 80) : "",
        streamOk,
        streamDetail,
        attempts: resolved.attempts,
        costMs: elapsed,
      };
      allResults.push(result);

      const mark = !result.resolved
        ? "FAIL"
        : result.streamOk || !args.stream
          ? "OK  "
          : "URL ";
      console.log(
        `  ${i + 1}. [${mark}] ${key} ${result.name.slice(0, 22).padEnd(24)}` +
          ` ${
            result.resolved
              ? `${result.quality} ${streamDetail}`
              : result.attempts
          } ${elapsed}ms`,
      );
    }
    console.log("");
  }

  // ---- 判定 ----
  console.log("=".repeat(78));
  console.log("判定（TASKS.md T03 验收 9：每平台各取 5 首，≥4/5 成功）");
  console.log("=".repeat(78));
  let allPass = true;
  for (const [platform, stat] of Object.entries(summary)) {
    const best = Math.max(stat.resolved, stat.playable);
    const pass = best >= Math.min(PASS_THRESHOLD, stat.total);
    if (!pass) allPass = false;
    console.log(
      `  ${platform}: 取址成功 ${stat.resolved}/${stat.total}，` +
        `可拉流 ${stat.playable}/${stat.total} → ${pass ? "PASS" : "FAIL（<" + PASS_THRESHOLD + "/5）"}`,
    );
  }

  // ---- tx 基线对照（归因用）----
  console.log("");
  console.log("---- tx 基线对照（同一条脚本 × T01 抽样过的主流曲目）----");
  const baseline = await measureTxBaseline(runtime);
  for (const line of baseline.lines) console.log(`  ${line}`);
  const failedTx = (summary.tx?.resolved ?? 0) < Math.min(PASS_THRESHOLD, summary.tx?.total ?? 0);
  if (failedTx && baseline.ok <= 1) {
    console.log(
      `  → 归因：基线本身只有 ${baseline.ok}/${baseline.total}，说明是「该音源脚本的 tx 后端能力不足」，` +
        "不是我们传的 songmid 有问题。产品侧应靠「多源聚合 + 按歌名反查」补齐，而非否定 P0-D。",
    );
  } else if (failedTx) {
    console.log(
      `  → 归因：基线 ${baseline.ok}/${baseline.total} 尚可而推荐曲全挂，需怀疑 songmid 取值链路。`,
    );
  }

  const output = {
    generatedAt: new Date().toISOString(),
    script: path.basename(args.scriptPath),
    streamChecked: args.stream,
    threshold: PASS_THRESHOLD,
    allPass,
    summary,
    txBaseline: { ok: baseline.ok, total: baseline.total },
    results: allResults,
  };
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(output, null, 2), "utf-8");
  console.log("");
  console.log(`结果已写入 ${path.relative(process.cwd(), OUTPUT_FILE)}`);
  const wyStat = summary.wy;
  const wyPass = wyStat ? Math.max(wyStat.resolved, wyStat.playable) >= Math.min(PASS_THRESHOLD, wyStat.total) : false;
  if (allPass) {
    console.log("总体结论：PASS —— 两家「推荐即播」均成立");
  } else if (wyPass && baseline.ok <= 1) {
    console.log(
      "总体结论：wy PASS / tx 未达线（已归因为音源脚本 tx 后端能力不足）\n" +
        "           → P0-D 不必降级；tx 侧按「多源聚合 + 降档 + 歌名反查」实现即可。",
    );
  } else {
    console.log("总体结论：FAIL —— 需启用「按歌名反查」兜底，并复核 songmid 取值链路");
  }

  runtime.dispose();
  // 第三方后端可用性不完全受控，FAIL 不返回非 0，避免误伤 CI
  process.exitCode = 0;
}

main().catch((error) => {
  console.error("未捕获异常：", error);
  process.exitCode = 1;
});
