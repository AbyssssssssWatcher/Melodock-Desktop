/**
 * @file tools/probe-folia-queue-ws.mjs
 * @description 诊断 F 播放队列链路第 1、2 环：直连 MeloDock 的 now-playing WS，
 *   打印连接瞬间补发的每个事件（重点 `queue`）以及随后 10 秒内的实时广播。
 *
 *   用法：node tools/probe-folia-queue-ws.mjs [seconds]
 */

const PORT = process.env.FOLIA_WS_PORT ?? "9863";
const WATCH_SECONDS = Number(process.argv[2] ?? 10);
const URL = `ws://127.0.0.1:${PORT}/api/ws/lyric`;

const summarize = (event, data) => {
    if (event === "queue") {
        const items = Array.isArray(data) ? data : [];
        return {
            count: items.length,
            first: items[0] ?? null,
            last: items[items.length - 1] ?? null,
            ids: items.slice(0, 6).map((item) => item?.id ?? null),
        };
    }
    if (event === "Track") {
        return data ? { id: data.id, title: data.title, author: data.author } : null;
    }
    if (event === "Lyric") {
        return data ? { title: data.title, lrc: String(data.lrc ?? "").slice(0, 40) } : null;
    }
    return data ?? null;
};

const main = async () => {
    console.log(`[probe] connecting ${URL}`);
    const socket = new WebSocket(URL);
    let opened = false;

    socket.addEventListener("open", () => {
        opened = true;
        console.log("[probe] connected, waiting for host resend…");
    });
    socket.addEventListener("error", (error) => {
        console.log("[probe] socket error", error?.message ?? error);
    });
    socket.addEventListener("message", (message) => {
        let payload;
        try {
            payload = JSON.parse(message.data);
        } catch {
            console.log("[probe] non-JSON frame", String(message.data).slice(0, 80));
            return;
        }
        const used = process.memoryUsage();
        console.log(
            `[probe] <- ${payload.event} ::`,
            JSON.stringify(summarize(payload.event, payload.data)),
        );
        void used;
    });

    await new Promise((resolve) => setTimeout(resolve, WATCH_SECONDS * 1000));
    console.log(`[probe] done (opened=${opened})`);
    socket.close();
};

main().catch((error) => {
    console.error("[probe] failed", error);
    process.exitCode = 1;
});