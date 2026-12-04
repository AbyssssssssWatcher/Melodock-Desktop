/**
 * @file 会话镜像：同步 get + 每次 set/clear 都递增 revision
 * @description
 * 运行：`npx tsx --test src/main/remote-api/__tests__/session-cache.test.ts`
 *
 * 两个包都靠 `revision` 检测「请求途中换号」：
 * - 汽水：`if (nowUser() !== userId) throw 'Qishui account changed during the request'`
 * - 波点：`if (sessions.revision !== qr.revision) return { state: 'expired' }`
 *
 * 漏加一次 revision，上一账号的响应就会被当成新账号的数据写进歌单 —— 静默的数据污染。
 * 所以这里把「每次 set/clear 都 +1」钉死。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { BridgeSessionCache } from "../session-cache";

test("[session-cache] get 是同步的，构造时就能读到初始值", () => {
    const cache = new BridgeSessionCache<{ token: string }>({
        deviceId: "dev-1",
        initial: { token: "a" },
    });
    const value = cache.get();
    assert.equal(value?.token, "a");
    assert.equal(cache.deviceId, "dev-1");
});

test("[session-cache] set 每次都给 revision +1（即使是同一个账号再登一次）", () => {
    const cache = new BridgeSessionCache<{ token: string }>({ deviceId: "dev-1" });
    assert.equal(cache.revision, 0);

    cache.set({ token: "a" });
    assert.equal(cache.revision, 1);

    // 同一个值也要 +1：包可能在同一秒内重新授权同一账号
    cache.set({ token: "a" });
    assert.equal(cache.revision, 2);

    cache.set({ token: "b" });
    assert.equal(cache.revision, 3);
    assert.equal(cache.get()?.token, "b");
});

test("[session-cache] clear 也要 +1，且清空后 get 返回 null", () => {
    const cache = new BridgeSessionCache<{ token: string }>({
        deviceId: "dev-1",
        initial: { token: "a" },
    });
    const before = cache.revision;
    cache.clear();
    assert.equal(cache.revision, before + 1);
    assert.equal(cache.get(), null);

    // 重复 clear 同样 +1（包据此判断「又被清了一次」）
    cache.clear();
    assert.equal(cache.revision, before + 2);
});

test("[session-cache] replace 幂等：值没变不制造 revision 噪声", () => {
    const cache = new BridgeSessionCache<{ token: string }>({ deviceId: "dev-1" });
    cache.set({ token: "a" });
    const afterSet = cache.revision;

    // 启动时 syncSessions() 会把同一份凭证重放一次
    cache.replace({ token: "a" });
    assert.equal(cache.revision, afterSet, "同一份凭证重放不应该让在途请求被丢弃");

    cache.replace({ token: "b" });
    assert.equal(cache.revision, afterSet + 1);

    cache.replace(null);
    assert.equal(cache.get(), null);
    assert.equal(cache.revision, afterSet + 2);
});

test("[session-cache] 变更回调拿得到新值与 revision，且回调抛错不影响镜像", () => {
    const seen: Array<{ token: string | null; revision: number }> = [];
    const cache = new BridgeSessionCache<{ token: string }>({
        deviceId: "dev-1",
        onChange: (value, revision) => {
            seen.push({ token: value?.token ?? null, revision });
        },
    });

    cache.set({ token: "a" });
    cache.clear();

    assert.deepEqual(seen, [
        { token: "a", revision: 1 },
        { token: null, revision: 2 },
    ]);

    const throwing = new BridgeSessionCache<{ token: string }>({
        deviceId: "dev-2",
        onChange: () => {
            throw new Error("boom");
        },
    });
    // 回调抛错不能让 set 半途而废（包依赖 set 的同步生效）
    throwing.set({ token: "x" });
    assert.equal(throwing.get()?.token, "x");
    assert.equal(throwing.revision, 1);
});
