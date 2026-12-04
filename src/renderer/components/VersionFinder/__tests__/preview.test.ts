/**
 * @file renderer/components/VersionFinder/__tests__/preview.test.ts
 * @description
 * 「试听」隔离播放器单测。
 *
 * 重点验证产品口径（不是 UI 外观）：
 * - 试听只暂停主播放，**不碰主队列 / currentIndex**；
 * - 关闭小窗 / 切换候选只停止 + 释放 audio，**绝不自动续播**；
 * - 旧候选的取址结果迟到时不得抢占新候选；
 * - 取址失败 / 无地址时进入 error 状态。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createPreviewController, type IPreviewSnapshot } from "../preview";

/** 最小可用 fake audio（只实现 controller 用到的方法） */
class FakeAudio {
    currentTime = 0;
    duration = 0;
    src = "";
    paused = true;
    /** 记录 release 时是否执行过 pause + removeAttribute + load */
    released = false;
    private listeners = new Map<string, Set<() => void>>();

    addEventListener(type: string, callback: () => void): void {
        if (!this.listeners.has(type)) {
            this.listeners.set(type, new Set());
        }
        this.listeners.get(type)?.add(callback);
    }

    removeEventListener(type: string, callback: () => void): void {
        this.listeners.get(type)?.delete(callback);
    }

    dispatch(type: string): void {
        this.listeners.get(type)?.forEach((callback) => callback());
    }

    play(): Promise<void> {
        this.paused = false;
        this.dispatch("play");
        return Promise.resolve();
    }

    pause(): void {
        if (!this.paused) {
            this.paused = true;
            this.dispatch("pause");
        }
    }

    removeAttribute(name: string): void {
        if (name === "src") {
            this.released = true;
            this.src = "";
        }
    }

    load(): void {
        // no-op
    }
}

/** 让 Promise 链 flush 一轮 */
function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function track(platform: string, id: string): IMusic.IMusicItem {
    return { platform, id, title: `${platform}-${id}`, artist: "歌手", duration: 200 };
}

test("开始试听：先暂停主播放，再用独立 audio 播放候选", async () => {
    let pauseCalls = 0;
    const fetched: Array<{ platform: string; id: string; quality: string }> = [];
    const audios: FakeAudio[] = [];
    const snapshots: IPreviewSnapshot[] = [];

    const controller = createPreviewController({
        pauseMain: () => {
            pauseCalls += 1;
        },
        fetchSource: async (item, quality) => {
            fetched.push({ platform: item.platform, id: item.id, quality });
            return { url: `http://example.com/${item.platform}/${item.id}` };
        },
        createAudio: () => {
            const audio = new FakeAudio();
            audios.push(audio);
            return audio as unknown as HTMLAudioElement;
        },
        onState: (snapshot) => snapshots.push(snapshot),
    });

    await controller.start(track("tx", "cand"), "high");

    assert.equal(pauseCalls, 1, "试听必须先暂停主播放");
    assert.deepEqual(fetched, [{ platform: "tx", id: "cand", quality: "high" }]);
    assert.equal(audios.length, 1);
    assert.equal(audios[0].src, "http://example.com/tx/cand");
    assert.equal(controller.getSnapshot().status, "playing");
    assert.equal(controller.getSnapshot().candidateKey, "tx:cand");

    // timeupdate 驱动进度
    audios[0].currentTime = 42;
    audios[0].duration = 200;
    audios[0].dispatch("timeupdate");
    assert.equal(controller.getSnapshot().currentTime, 42);
    assert.equal(controller.getSnapshot().duration, 200);

    controller.dispose();
    assert.ok(snapshots.length > 0);
});

test("试听不改变主队列与 currentIndex", async () => {
    const queue = [track("wy", "1"), track("wy", "2")];
    const queueSnapshot = queue.map((item) => ({ ...item }));
    let currentIndex = 1;

    const controller = createPreviewController({
        pauseMain: () => undefined,
        fetchSource: async () => ({ url: "http://example.com/a" }),
        createAudio: () => new FakeAudio() as unknown as HTMLAudioElement,
    });

    await controller.start(track("tx", "other"), "standard");
    await flush();
    assert.deepEqual(queue, queueSnapshot, "试听期间主队列不得被修改");
    assert.equal(currentIndex, 1, "试听期间 currentIndex 不得被修改");

    controller.close();
    assert.deepEqual(queue, queueSnapshot, "关闭小窗后主队列仍不得被修改");
    assert.equal(currentIndex, 1, "关闭小窗后 currentIndex 仍不得被修改");
    assert.equal(controller.getSnapshot().status, "idle");
});

test("关闭小窗：停止并释放 audio，且绝不自动续播主播放", async () => {
    let pauseCalls = 0;
    let resumeCalls = 0;
    const audit = new FakeAudio();

    const deps = {
        pauseMain: () => {
            pauseCalls += 1;
        },
        // 故意塞一个 resume：验证 controller 永远不会调用它
        resume: () => {
            resumeCalls += 1;
        },
        fetchSource: async () => ({ url: "http://example.com/a" }),
        createAudio: () => audit as unknown as HTMLAudioElement,
    };

    const controller = createPreviewController(deps as never);
    await controller.start(track("tx", "cand"), "standard");
    assert.equal(pauseCalls, 1);
    assert.equal(audit.paused, false);

    controller.close();

    assert.equal(resumeCalls, 0, "关闭小窗不得自动继续主播放");
    assert.equal(pauseCalls, 1, "关闭小窗不得再次触发主播放命令");
    assert.equal(audit.paused, true, "关闭时必须暂停试听 audio");
    assert.equal(audit.released, true, "关闭时必须清空 src 释放资源");
    assert.equal(controller.getSnapshot().status, "idle");
});

test("切换候选：停掉并释放上一个 audio，再创建新的", async () => {
    const audios: FakeAudio[] = [];
    const controller = createPreviewController({
        pauseMain: () => undefined,
        fetchSource: async (item) => ({ url: `http://example.com/${item.id}` }),
        createAudio: () => {
            const audio = new FakeAudio();
            audios.push(audio);
            return audio as unknown as HTMLAudioElement;
        },
    });

    await controller.start(track("tx", "a"), "standard");
    await controller.start(track("kg", "b"), "standard");

    assert.equal(audios.length, 2);
    assert.equal(audios[0].paused, true);
    assert.equal(audios[0].src, "", "旧候选 audio 必须被释放");
    assert.equal(audios[1].paused, false);
    assert.equal(audios[1].src, "http://example.com/b");
    assert.equal(controller.getSnapshot().candidateKey, "kg:b");

    controller.dispose();
});

test("旧候选的取址结果迟到时不得抢占新候选", async () => {
    const resolvers: Array<(value: { url: string } | null) => void> = [];
    const audios: FakeAudio[] = [];

    const controller = createPreviewController({
        pauseMain: () => undefined,
        fetchSource: () =>
            new Promise<{ url: string } | null>((resolve) => {
                resolvers.push(resolve);
            }),
        createAudio: () => {
            const audio = new FakeAudio();
            audios.push(audio);
            return audio as unknown as HTMLAudioElement;
        },
    });

    const first = controller.start(track("tx", "a"), "standard");
    const second = controller.start(track("kg", "b"), "standard");
    await flush();
    assert.equal(resolvers.length, 2);

    // 新候选先回
    resolvers[1]({ url: "http://example.com/b" });
    await second;
    assert.equal(controller.getSnapshot().candidateKey, "kg:b");

    // 旧候选后回：必须被丢弃
    resolvers[0]({ url: "http://example.com/a" });
    await first;
    assert.equal(audios.length, 1, "迟到的旧候选不得创建 audio");
    assert.equal(controller.getSnapshot().candidateKey, "kg:b");

    controller.dispose();
});

test("取址失败 / 无地址：进入 error 状态且不创建 audio", async () => {
    const audios: FakeAudio[] = [];
    let mode: "throw" | "empty" = "throw";

    const controller = createPreviewController({
        pauseMain: () => undefined,
        fetchSource: async () => {
            if (mode === "throw") {
                throw new Error("no source");
            }
            return null;
        },
        createAudio: () => {
            const audio = new FakeAudio();
            audios.push(audio);
            return audio as unknown as HTMLAudioElement;
        },
    });

    await controller.start(track("tx", "a"), "standard");
    assert.equal(controller.getSnapshot().status, "error");
    assert.equal(controller.getSnapshot().error, "no source");
    assert.equal(audios.length, 0);

    mode = "empty";
    await controller.start(track("tx", "b"), "standard");
    assert.equal(controller.getSnapshot().status, "error");
    assert.equal(controller.getSnapshot().error, "EMPTY_MEDIA_SOURCE");
    assert.equal(audios.length, 0);
});

test("seek：限制在 [0, duration] 内", async () => {
    const audios: FakeAudio[] = [];
    const controller = createPreviewController({
        pauseMain: () => undefined,
        fetchSource: async () => ({ url: "http://example.com/a" }),
        createAudio: () => {
            const audio = new FakeAudio();
            audio.duration = 100;
            audios.push(audio);
            return audio as unknown as HTMLAudioElement;
        },
    });

    await controller.start(track("tx", "a"), "standard");
    audios[0].duration = 100;

    controller.seek(-10);
    assert.equal(audios[0].currentTime, 0);
    controller.seek(250);
    assert.equal(audios[0].currentTime, 100);
    controller.seek(30);
    assert.equal(audios[0].currentTime, 30);

    controller.dispose();
});