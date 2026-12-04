/**
 * @file platform-http 正式版单测（T05）
 * @description
 * 运行：`npx tsx --test src/shared/platform-http/main/__tests__/platform-request.test.ts`
 *
 * 覆盖：代理默认直连、`comm` 补全（只补缺失）、重试退避（5xx 重试 / 4xx 不重试）、
 * 请求去重（并发合并）、`verdict` 判定、鉴权降级、charset 解码。
 *
 * 全部用**假传输**（`configurePlatformHttp({ transport })`），不打真实网络。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    clearInFlightRequests,
    classifyResponse,
    configurePlatformHttp,
    ensureTxComm,
    getPlatformHttpConfig,
    platformRequest,
    resetPlatformHttpConfig,
    type ITransportRequest,
    type ITransportResponse,
} from "../index";
import { decodeBody } from "../charset";

/** 造一个传输响应 */
function makeResponse(body: string | Buffer, init: Partial<ITransportResponse> = {}): ITransportResponse {
    return {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json;charset=utf-8" },
        buffer: Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8"),
        ...init,
    };
}

/** 记录调用的假传输 */
function createTransport(handler: (request: ITransportRequest, callIndex: number) => ITransportResponse | Promise<ITransportResponse>) {
    const calls: ITransportRequest[] = [];
    const transport = async (request: ITransportRequest): Promise<ITransportResponse> => {
        const index = calls.length;
        calls.push(request);
        return handler(request, index);
    };
    return { transport, calls };
}

/** 每个用例前重置全局配置，避免串味 */
function setup() {
    resetPlatformHttpConfig();
    clearInFlightRequests();
    configurePlatformHttp({ retryBackoffMs: 1 });
}

test("1. 默认代理策略 = 直连（false），且显式传给传输层（不读 HTTP_PROXY）", async () => {
    setup();
    const { transport, calls } = createTransport(() => makeResponse("{\"code\":0}"));
    configurePlatformHttp({ transport });

    await platformRequest({ platform: "wy", url: "https://example.com/a" });

    assert.equal(getPlatformHttpConfig().proxy, false, "默认必须是 false");
    assert.equal(calls[0].proxy, false, "必须显式传 false（否则 axios 会读环境变量）");
    console.log("  \u2713 [1] 代理默认直连 — transport 收到 proxy=false");
});

test("2. tx comm 补全：无 comm 时补三个键；有部分时只补缺失；非 musicu 不动", () => {
    // 无 comm
    const filled = ensureTxComm("tx", "https://u.y.qq.com/cgi-bin/musicu.fcg", { req: {} }) as Record<string, unknown>;
    assert.deepEqual(filled.comm, { ct: 24, cv: 0, format: "json" });

    // 已有部分 comm：ct 被尊重，只补 cv/format
    const partial = ensureTxComm("tx", "https://u.y.qq.com/cgi-bin/musicu.fcg", {
        comm: { ct: 50, other: 1 },
    }) as Record<string, any>;
    assert.equal(partial.comm.ct, 50, "已有 ct 不能被覆盖");
    assert.equal(partial.comm.cv, 0);
    assert.equal(partial.comm.format, "json");
    assert.equal(partial.comm.other, 1, "无关字段不能丢");

    // 字符串体也要能补（调用方可能已序列化）
    const fromString = ensureTxComm("tx", "https://u.y.qq.com/cgi-bin/musicu.fcg", "{\"comm\":{\"ct\":50}}") as string;
    assert.equal(JSON.parse(fromString).comm.format, "json");

    // 非 musicu / 非 tx：原样返回
    assert.deepEqual(ensureTxComm("tx", "https://c.y.qq.com/soso/x.fcg", { a: 1 }), { a: 1 });
    assert.deepEqual(ensureTxComm("wy", "https://u.y.qq.com/cgi-bin/musicu.fcg", { a: 1 }), { a: 1 });
    console.log("  \u2713 [2] comm 补全 — 只补缺失键（ct:50 被尊重），非 musicu 不动");
});

test("3. 重试：5xx 重试到上限后成功；4xx 不重试且抛 PlatformHttpError", async () => {
    setup();
    // 前两次 500，第三次 200
    const retryable = createTransport((_request, index) =>
        // wy 的成功码是 200（tx 才是 0）——用错码会得到 verdict=unknown
        index < 2 ? makeResponse("oops", { status: 500 }) : makeResponse("{\"code\":200}"),
    );
    configurePlatformHttp({ transport: retryable.transport, retries: 2 });
    const okResult = await platformRequest({ platform: "wy", url: "https://example.com/retry" });
    assert.equal(retryable.calls.length, 3, "应重试 2 次（共 3 次请求）");
    assert.equal(okResult.retryCount, 2);
    assert.equal(okResult.verdict, "ok");

    // 4xx：只请求一次
    setup();
    const noRetry = createTransport(() => makeResponse("nope", { status: 404 }));
    configurePlatformHttp({ transport: noRetry.transport, retries: 2 });
    await assert.rejects(
        () => platformRequest({ platform: "wy", url: "https://example.com/404" }),
        (error: unknown) => {
            assert.equal((error as { status?: number }).status, 404);
            assert.equal((error as { kind?: string }).kind, "http");
            return true;
        },
    );
    assert.equal(noRetry.calls.length, 1, "4xx 不允许重试");
    console.log("  \u2713 [3] 重试策略 — 5xx 共 3 次请求后成功；4xx 仅 1 次且抛错");
});

test("4. 请求去重：同一 URL 并发 → 只打一次网络", async () => {
    setup();
    const { transport, calls } = createTransport(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return makeResponse("{\"code\":0,\"data\":1}");
    });
    configurePlatformHttp({ transport });

    const [a, b] = await Promise.all([
        platformRequest({ platform: "wy", url: "https://example.com/same" }),
        platformRequest({ platform: "wy", url: "https://example.com/same" }),
    ]);

    assert.equal(calls.length, 1, "在途请求必须合并");
    assert.deepEqual(a.data, b.data);

    // 结算后应能重新发起（不能永久命中）
    await platformRequest({ platform: "wy", url: "https://example.com/same" });
    assert.equal(calls.length, 2, "结算后必须重新请求");
    console.log("  \u2713 [4] 请求去重 — 并发 2 次只发 1 次；结算后可重发");
});

test("5. verdict：tx 的 code:0+subcode:1 判为 headerOrParam（不抛错，靠 verdict 分流）", async () => {
    setup();
    const { transport } = createTransport(() =>
        makeResponse("{\"code\":0,\"subcode\":1,\"msg\":\"invalid referer\",\"cdlist\":[]}"),
    );
    configurePlatformHttp({ transport });

    const result = await platformRequest<{ code: number; subcode: number }>({
        platform: "tx",
        url: "https://c.y.qq.com/qzone/x.fcg",
        parse: "jsonp",
    });
    assert.equal(result.status, 200, "HTTP 层是 200，不能抛");
    assert.equal(result.verdict, "headerOrParam", "必须靠 verdict 识别伪成功");
    console.log("  \u2713 [5] verdict=headerOrParam（tx code:0+subcode:1）");
});

test("6. 鉴权降级：带 Cookie 判 authFailed → 匿名重试成功并标记 degraded", async () => {
    setup();
    const { transport, calls } = createTransport((request, index) => {
        if (index === 0) {
            assert.ok(request.headers["Cookie"], "第一次必须带 Cookie");
            return makeResponse("{\"code\":301}");
        }
        assert.equal(request.headers["Cookie"], undefined, "降级后不能带 Cookie");
        return makeResponse("{\"code\":200,\"playlist\":{\"id\":1}}");
    });
    configurePlatformHttp({
        transport,
        cookieProvider: async () => "MUSIC_U=fake-cookie",
    });

    const result = await platformRequest({ platform: "wy", url: "https://music.163.com/api/x" });

    assert.equal(calls.length, 2, "应发生一次匿名重试");
    assert.equal(result.degraded, true);
    assert.equal(result.verdict, "ok");
    assert.equal(result.authed, false, "降级后本次响应是匿名的");
    console.log("  \u2713 [6] 鉴权降级 — 带 Cookie 失败 → 匿名重试成功，degraded=true");
});

test("7. 无凭证时不带 Cookie，也不触发降级", async () => {
    setup();
    const { transport, calls } = createTransport(() => makeResponse("{\"code\":200}"));
    configurePlatformHttp({ transport, cookieProvider: async () => null });

    const result = await platformRequest({ platform: "wy", url: "https://music.163.com/api/y" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["Cookie"], undefined);
    assert.equal(result.authed, false);
    assert.equal(result.degraded, false);
    console.log("  \u2713 [7] 无凭证 — 匿名请求，不降级");
});

test("8. parse: jsonp 容忍歌名含括号；parse: text 原样返回", async () => {
    setup();
    const jsonp = createTransport(() =>
        makeResponse("jsonCallback({\"code\":0,\"cdlist\":[{\"songname\":\"曹操 (Live)\"}]})"),
    );
    configurePlatformHttp({ transport: jsonp.transport });
    const parsed = await platformRequest<{ cdlist: Array<{ songname: string }> }>({
        platform: "tx",
        url: "https://c.y.qq.com/x.fcg",
        parse: "jsonp",
    });
    assert.equal(parsed.data.cdlist[0].songname, "曹操 (Live)");

    setup();
    const text = createTransport(() => makeResponse("plain text body"));
    configurePlatformHttp({ transport: text.transport });
    const asText = await platformRequest<string>({
        platform: "wy",
        url: "https://example.com/t.txt",
        parse: "text",
    });
    assert.equal(asText.data, "plain text body");
    console.log("  \u2713 [8] 解析 — jsonp 含括号正常、text 原样");
});

test("9. charset：Content-Type 声明优先；未声明且非 UTF-8 时回退 GB18030", () => {
    const gbkBuffer = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 「中文」的 GBK 编码
    const declared = decodeBody(gbkBuffer, "text/plain; charset=GBK");
    assert.equal(declared.text, "中文");
    assert.equal(declared.charset, "gb18030", "GBK 统一按 gb18030 解码");

    const fallback = decodeBody(gbkBuffer, "text/plain");
    assert.equal(fallback.charset, "gb18030", "未声明且 UTF-8 解出替换字符 → 回退 GB18030");
    assert.equal(fallback.text, "中文");

    const utf8 = decodeBody(Buffer.from("网易云", "utf8"), "application/json");
    assert.equal(utf8.text, "网易云");
    assert.equal(utf8.charset, "utf-8");
    console.log("  \u2713 [9] charset — 声明优先 / 未声明回退 GB18030 / UTF-8 正常");
});

test("10. 平台固定头：wy/tx 注入对应 Referer；u.y.qq.com 用移动端 UA", async () => {
    setup();
    const { transport, calls } = createTransport(() => makeResponse("{\"code\":0}"));
    configurePlatformHttp({ transport });

    await platformRequest({ platform: "wy", url: "https://music.163.com/api/a" });
    assert.equal(calls[0].headers["Referer"], "https://music.163.com/");

    await platformRequest({ platform: "tx", url: "https://c.y.qq.com/a.fcg" });
    assert.equal(calls[1].headers["Referer"], "https://y.qq.com/");

    await platformRequest({ platform: "tx", url: "https://u.y.qq.com/cgi-bin/musicu.fcg", method: "POST", body: {} });
    assert.ok(/iPhone/.test(calls[2].headers["User-Agent"]), "u.y.qq.com 应使用移动端 UA");
    console.log("  \u2713 [10] 固定头 — wy/tx Referer 正确，u.y.qq.com 移动端 UA");
});

test("11. 回归：响应体的 `status` 不得覆盖 HTTP 状态（kg 的业务码就叫 `status`）", async () => {
    // ⚠️ 这条锁的是一个**曾经真实存在**的 bug：
    //    组装判定入参时写成 `{ status: response.status, ...响应体 }`，
    //    响应体在后会把 status 盖掉。kg 的业务码字段也叫 `status`（1=成功 / 0=参数错），
    //    于是每条成功的 kg 响应都被判成 `unknown` → 适配器 `assertVerdictOk` 抛 WJ-2002
    //    （症状：数据明明是对的，却报「接口异常」）。
    //
    // 修法：`status: response.status` 挪到展开之后 + 业务码另存 `bizStatus`。
    // **谁把顺序改回去，这条会红。**

    // ① 经 platformRequest：kg 成功响应必须判 ok
    setup();
    const success = createTransport(() =>
        makeResponse(JSON.stringify({ status: 1, errcode: 0, error: "", data: { total: 0, info: [] } })),
    );
    configurePlatformHttp({ transport: success.transport });
    const successResponse = await platformRequest({
        platform: "kg",
        url: "http://mobilecdn.kugou.com/api/v3/special/song",
    });
    assert.equal(
        successResponse.verdict,
        "ok",
        "kg 的 status:1 是业务成功码，不能因为和 HTTP status 同名就被判成 unknown",
    );
    assert.equal(successResponse.status, 200, "返回体上的 status 仍必须是 HTTP 状态");

    // ② kg 参数错（status:0）→ headerOrParam（告警修代码，不是 unknown）
    setup();
    const paramError = createTransport(() =>
        makeResponse(JSON.stringify({ status: 0, error: "参数不合法", data: null })),
    );
    configurePlatformHttp({ transport: paramError.transport });
    const paramResponse = await platformRequest({
        platform: "kg",
        url: "http://mobilecdn.kugou.com/api/v3/special/song",
    });
    assert.equal(paramResponse.verdict, "headerOrParam");

    // ③ 429 优先级最高：即便响应体带 `status:1`，也只认 HTTP 状态
    //    （`classifyResponse` 是导出给 T03/T23 直接调用的「单一判定入口」，
    //     这条规则不能因为某个平台把业务码命名为 status 就静默失效）
    assert.equal(classifyResponse("kg", { status: 429, bizStatus: 1 }), "rateLimited");

    // ④ wy / tx 完全不受 `bizStatus` 影响（回归护栏：kg 的规则不得外溢）
    assert.equal(classifyResponse("wy", { status: 200, code: 200, bizStatus: 0 }), "ok");
    assert.equal(classifyResponse("tx", { status: 200, code: 0, bizStatus: 0 }), "ok");
    assert.equal(classifyResponse("wy", { status: 200, code: 404, bizStatus: 1 }), "headerOrParam");

    console.log("  \u2713 [11] status/业务码分离 — kg ok/headerOrParam 正确，429 优先，wy/tx 零影响");
});

