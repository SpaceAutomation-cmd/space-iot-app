/**
 * Audit M-05: the legacy devices/{segment}/... MQTT path uses indexed lookups only.
 * No full-collection Device.find({}) and no suffix regex on the hot path.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { Device, mqttTopicKeyOf, syncTopicKeyOnUpdate } from '../models/Device';
import { backfillDeviceTopicKeys, deviceTopicFilters, updateDeviceByTopicSegment } from '../services/deviceTopicLookup';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n');
/** The body of handleMqttMessage (up to its closing top-level brace). */
const handlerSrc = (() => {
  const start = serverSrc.indexOf('const handleMqttMessage');
  const end = serverSrc.indexOf('\n};\n', start);
  return serverSrc.slice(start, end);
})();

describe('mqttTopicKeyOf', () => {
  test('last topic segment, lower-cased', () => {
    assert.equal(mqttTopicKeyOf('devices/ABC123'), 'abc123');
    assert.equal(mqttTopicKeyOf('site/a/Pump-7'), 'pump-7');
    assert.equal(mqttTopicKeyOf('plain'), 'plain');
  });
  test('nothing usable → undefined', () => {
    for (const v of [undefined, null, 42, '', 'devices/']) assert.equal(mqttTopicKeyOf(v), undefined);
  });
});

describe('Device schema keeps mqttTopicKey in step', () => {
  test('validate hook sets the key from mqttTopic', async () => {
    const doc = new Device({ name: 'x', type: 'switch', mqttTopic: 'devices/Legacy-Pump' });
    await doc.validate();
    assert.equal(doc.mqttTopicKey, 'legacy-pump');
  });

  test('update hook adds the key when $set (or a plain update) sets mqttTopic', () => {
    const run = (u: any) => {
      let out = u;
      syncTopicKeyOnUpdate({ getUpdate: () => u, setUpdate: (n) => { out = n; } });
      return out;
    };
    assert.deepEqual(run({ $set: { mqttTopic: 'devices/ABC', lastSeen: 1 } }).$set, { mqttTopic: 'devices/ABC', lastSeen: 1, mqttTopicKey: 'abc' });
    assert.equal(run({ mqttTopic: 'devices/Q' }).$set.mqttTopicKey, 'q');
    assert.deepEqual(run({ $set: { status: 'online' } }), { $set: { status: 'online' } }, 'untouched without a topic');
    assert.deepEqual(run([{ $set: { a: 1 } }]), [{ $set: { a: 1 } }], 'pipelines untouched');
  });

  test('mqttTopicKey is indexed', () => {
    assert.ok(Device.schema.indexes().some(([spec]) => Object.keys(spec).join() === 'mqttTopicKey')
      || (Device.schema.path('mqttTopicKey') as any)?.options?.index === true);
  });
});

describe('deviceTopicFilters', () => {
  test('exact topic, then normalised key, then _id for a 24-hex id', () => {
    const id = new mongoose.Types.ObjectId().toHexString();
    assert.deepEqual(deviceTopicFilters(id), [{ mqttTopic: `devices/${id}` }, { mqttTopicKey: id.toLowerCase() }, { _id: id }]);
    assert.deepEqual(deviceTopicFilters('Pump7'), [{ mqttTopic: 'devices/Pump7' }, { mqttTopicKey: 'pump7' }]);
  });

  test('no filter is ever a RegExp (index-friendly equality only)', () => {
    for (const f of deviceTopicFilters('abc.*$')) for (const v of Object.values(f)) assert.ok(!(v instanceof RegExp));
  });

  test('empty, oversized, wildcard or non-string segments are never looked up', () => {
    for (const s of ['', 'x'.repeat(129), 'a+b', 'a#', 'a/b', 'a b', undefined, 42]) assert.deepEqual(deviceTopicFilters(s), []);
  });
});

describe('updateDeviceByTopicSegment / backfill (in-memory model)', () => {
  let col: MemoryCollection;
  let restore: () => void;
  let finds = 0;

  beforeEach(() => {
    col = memoryCollection([['mqttTopic']]);
    restore = installStubs(Device, col);
    finds = 0;
    const realFind = (Device as any).find;
    (Device as any).find = (...args: any[]) => { finds += 1; return realFind(...args); };
  });
  afterEach(() => restore());

  const presence = { $set: { status: 'online', lastSeen: new Date() } };

  test('exact registered topic', async () => {
    const d = await seed(col, { name: 'a', mqttTopic: 'devices/abc', mqttTopicKey: 'abc', status: 'offline' });
    const r = await updateDeviceByTopicSegment<any>('abc', presence, { returnDocument: 'after' });
    assert.equal(String(r._id), String(d._id));
    assert.equal(col.docs[0].status, 'online');
  });

  test('legacy free-form topic, case-insensitive, via the key (what the suffix regex did)', async () => {
    const d = await seed(col, { name: 'a', mqttTopic: 'farm/Zone1/Pump-7', mqttTopicKey: 'pump-7', status: 'offline' });
    const r = await updateDeviceByTopicSegment<any>('PUMP-7', presence, { returnDocument: 'after' });
    assert.equal(String(r?._id), String(d._id));
  });

  test('SCADA firmware: _id as the segment', async () => {
    const d = await seed(col, { name: 'a', mqttTopic: 'custom/topic', mqttTopicKey: 'topic', status: 'offline' });
    const r = await updateDeviceByTopicSegment<any>(String(d._id), presence, { returnDocument: 'after' });
    assert.equal(String(r?._id), String(d._id));
  });

  test('unknown device: null, no collection scan', async () => {
    await seed(col, { name: 'a', mqttTopic: 'devices/abc', mqttTopicKey: 'abc' });
    assert.equal(await updateDeviceByTopicSegment('nobody', presence), null);
    assert.equal(finds, 0, 'Device.find is never called on the lookup path');
  });

  test('backfill sets keys only where missing, in batches, and terminates on unusable topics', async () => {
    await seed(col, { name: 'a', mqttTopic: 'devices/ABC' });
    await seed(col, { name: 'b', mqttTopic: 'x/Y/Zed' });
    await seed(col, { name: 'c', mqttTopic: 'devices/' });
    await seed(col, { name: 'd', mqttTopic: 'devices/kept', mqttTopicKey: 'kept' });
    assert.equal(await backfillDeviceTopicKeys(2), 3);
    assert.deepEqual(col.docs.map((d) => d.mqttTopicKey), ['abc', 'zed', '', 'kept']);
    assert.equal(await backfillDeviceTopicKeys(2), 0, 'idempotent');
  });
});

describe('server.ts MQTT hot path (static)', () => {
  test('handleMqttMessage uses the indexed lookup', () => {
    assert.ok(handlerSrc.length > 1000, 'handler located');
    assert.equal((handlerSrc.match(/updateDeviceByTopicSegment</g) ?? []).length, 2, 'online and data paths');
  });

  test('no full-collection scan and no suffix regex in the handler', () => {
    assert.doesNotMatch(handlerSrc, /Device\.find\(\s*\{\s*\}/);
    assert.doesNotMatch(handlerSrc, /new RegExp\(/);
    assert.doesNotMatch(handlerSrc, /topicSuffix/);
  });

  test('backfill runs at start-up', () => {
    assert.match(serverSrc, /await backfillDeviceTopicKeys\(\)/);
  });
});
