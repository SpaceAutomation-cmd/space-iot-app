#!/usr/bin/env node
/**
 * Synthetic 4G I/O controller (firmware protocol v2) for isolated testing — NO hardware.
 * Mirrors firmware/spaceiot_4g_io_controller: same topics, telemetry fields, command
 * validation, duplicate suppression and ACK format. Outputs are simulated in memory only.
 *
 * Usage (password via env, never on the command line):
 *   SIM_CONTROLLER_PASSWORD=<one-time password> node scripts/controller-simulator.mjs \
 *     --id c4g-xxxxxxxxxxxxxxxx [--host 127.0.0.1] [--port 1883] [--tls] [--proto 2|1]
 *     [--interval 2000] [--keepalive 60] [--ca ca.pem] [--allow-remote]
 *
 * Safety: refuses any host other than localhost/127.0.0.1/::1 unless --allow-remote is given.
 */
import { createRequire } from 'module';
import crypto from 'crypto';
import { readFileSync } from 'fs';

const require = createRequire(import.meta.url);
const mqtt = require('mqtt');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def; };
const flag = (name) => args.includes(`--${name}`);

const id = opt('id');
const host = opt('host', '127.0.0.1');
const port = Number(opt('port', flag('tls') ? '8883' : '1883'));
const proto = Number(opt('proto', '2'));
const intervalMs = Number(opt('interval', '2000'));
const keepalive = Number(opt('keepalive', '60'));
const password = process.env.SIM_CONTROLLER_PASSWORD;

if (!/^c4g-[0-9a-f]{16}$/.test(id ?? '')) { console.error('--id must be the MQTT identity c4g-<16 hex>'); process.exit(2); }
if (!password) { console.error('Set SIM_CONTROLLER_PASSWORD in the environment'); process.exit(2); }
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !flag('allow-remote')) {
  console.error(`Refusing non-local host ${host} without --allow-remote`); process.exit(2);
}

const T = { state: `controllers/${id}/state`, cmd: `controllers/${id}/cmd`, ack: `controllers/${id}/ack` };
const started = Date.now();
const io = { di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [0, 0], ao_v: [0, 0] };   // outputs start safe (LOW / 0 V)
const recent = [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const caFile = opt('ca');   // PEM CA for --tls with a private/self-signed broker certificate
const client = mqtt.connect(`${flag('tls') ? 'mqtts' : 'mqtt'}://${host}:${port}`, {
  clientId: id, username: id, password, clean: true, keepalive, reconnectPeriod: 5000, connectTimeout: 10000,
  ...(caFile ? { ca: readFileSync(caFile) } : {}),
  ...(caFile && !/^[\d.:]+$/.test(host) ? { servername: opt('servername', host) } : {}),   // SNI only for DNS names
});

const telemetry = () => JSON.stringify({
  di: io.di, do: io.do,
  ai_v: io.ai_v.map((v) => Number(v.toFixed(3))), ao_v: io.ao_v.map((v) => Number(v.toFixed(2))),
  uptime_s: Math.floor((Date.now() - started) / 1000),
  ...(proto >= 2 ? { fw: 'simulator-2.0.0', proto: 2, csq: 20, rssi_dbm: -73 } : {}),
});
const publishState = () => client.connected && client.publish(T.state, telemetry(), { qos: 0 });
const sendAck = (cid, ok, code) => client.publish(T.ack, JSON.stringify({ id: cid, st: ok ? 'ok' : 'rejected', ...(code ? { code } : {}) }), { qos: 0 });

function onCommand(raw) {
  if (proto < 2) {                                   // prototype text: "DO1=1" / "AO2=1.65"
    const m = /^(DO[1-4]|AO[12])=([0-9.]+)$/.exec(raw);
    if (!m) return;
    const i = Number(m[1][2]) - 1;
    if (m[1].startsWith('DO') && (m[2] === '0' || m[2] === '1')) io.do[i] = Number(m[2]);
    if (m[1].startsWith('AO')) io.ao_v[i] = Math.round((Math.min(3.3, Number(m[2])) / 3.3) * 255) / 255 * 3.3;
    return publishState();
  }
  let c;
  try { c = JSON.parse(raw); } catch { return console.log('command ignored: not JSON'); }
  if (typeof c?.id !== 'string' || !UUID.test(c.id)) return console.log('command ignored: missing/invalid id');
  if (recent.includes(c.id)) return sendAck(c.id, true, 'duplicate');
  if (typeof c.v !== 'number') return sendAck(c.id, false, 'bad_value');
  if (/^DO[1-4]$/.test(c.ch)) {
    if (c.v !== 0 && c.v !== 1) return sendAck(c.id, false, 'bad_value');
    io.do[Number(c.ch[2]) - 1] = c.v;
  } else if (/^AO[12]$/.test(c.ch)) {
    if (c.v < 0 || c.v > 3.3) return sendAck(c.id, false, 'value_out_of_range');
    io.ao_v[Number(c.ch[2]) - 1] = Math.round((c.v / 3.3) * 255) / 255 * 3.3;   // 8-bit DAC quantization
  } else {
    return sendAck(c.id, false, 'bad_channel');
  }
  recent.push(c.id); if (recent.length > 8) recent.shift();
  console.log(`applied ${c.ch}=${c.v} (simulated)`);
  sendAck(c.id, true);
  publishState();
}

client.on('connect', () => {
  console.log(`connected as ${id} to ${host}:${port} (proto ${proto})`);
  client.subscribe(T.cmd, { qos: 0 }, (err, granted) => {
    if (err || granted?.some((g) => g.qos === 128)) console.log('command subscription refused');
    publishState();
  });
});
client.on('message', (topic, payload) => { if (topic === T.cmd) onCommand(payload.toString('utf8')); });
client.on('error', (e) => console.log('mqtt error:', e.message));   // never prints the password
client.on('close', () => console.log('disconnected'));

const timer = setInterval(() => {
  io.ai_v = [1.2 + Math.random() * 0.05, 2.3 + Math.random() * 0.05];   // synthetic, labelled simulator
  if (crypto.randomInt(10) === 0) io.di[crypto.randomInt(4)] ^= 1;
  publishState();
}, intervalMs);

const stop = () => { clearInterval(timer); client.end(false, {}, () => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
