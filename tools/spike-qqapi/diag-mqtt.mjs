/**
 * 诊断脚本（Node 18 vs Node 24 差异定位用）：
 * 直接调用包内部的 MQTT WebSocket 连接器，把被包吞掉的 TypeError 栈打出来。
 *
 * 用法：
 *   node diag-mqtt.mjs            # 当前 Node
 *   npx --yes node@18.20.8 diag-mqtt.mjs
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mqtt = require('./node_modules/@yakult-green-tea/qq-music-api/dist/src/services/auth/mqtt.js');
const ws = require('ws');

console.log('node =', process.version, 'ws =', require('ws/package.json').version);

const connect = mqtt.webSocketConnect(ws);
try {
  const socket = await connect(`wss://${mqtt.MQTT_HOST}${mqtt.MQTT_INITIAL_PATH}`, 'mqtt', {
    message: () => {},
    error: (e) => console.log('[handler.error]', e?.message),
    close: () => console.log('[handler.close]'),
  });
  console.log('[diag] ws connected OK');
  socket.close();
} catch (error) {
  console.log('[diag] connect failed:', error?.name, error?.message);
  console.log(String(error?.stack ?? error).split('\n').slice(0, 15).join('\n'));
}
process.exit(0);