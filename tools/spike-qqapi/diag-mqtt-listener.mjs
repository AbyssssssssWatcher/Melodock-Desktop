/**
 * 诊断 2：走完整的 MQTT listener（connect → subscribe），把被包映射成
 * `failureStage: 'mqtt-listener' / unexpected-error` 的底层 TypeError 栈打出来。
 *
 * qrcodeId 用占位串即可：握手与订阅在 qrcodeId 语义校验之前完成，
 * 这里只为区分「握手/订阅阶段的 TypeError」和「上游拒绝」。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mqtt = require('./node_modules/@yakult-green-tea/qq-music-api/dist/src/services/auth/mqtt.js');
const ws = require('ws');

console.log('node =', process.version);

const listener = mqtt.createMqttListen(ws)('x'.repeat(91), (event) => {
  console.log('[event]', event?.type);
}, 5000);

try {
  await listener.ready;
  console.log('[diag2] listener ready (subscribe ok)');
} catch (error) {
  console.log('[diag2] listener failed:', error?.name, '|', error?.message);
  console.log(String(error?.stack ?? error).split('\n').slice(0, 15).join('\n'));
}
listener.close();
setTimeout(() => process.exit(0), 300).unref();