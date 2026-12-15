// Mongoose 9: `{ new: true }` is deprecated in favour of `{ returnDocument: 'after' }`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { memoryCollection, seed } from './helpers/memoryModel';

const SRC = path.join(__dirname, '..');
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sources(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

describe('findOneAndUpdate returns the updated document via returnDocument', () => {
  test('no production source passes the deprecated { new: true } option', () => {
    const offenders = sources(SRC).filter((f) => /\bnew:\s*true\b/.test(readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f));
    assert.deepEqual(offenders, []);
  });

  test("the memory model treats returnDocument: 'after' exactly like the legacy new: true", async () => {
    const col = memoryCollection();
    await seed(col, { name: 'a', count: 1 });
    const after = await col.stubs.findOneAndUpdate({ name: 'a' }, { $inc: { count: 1 } }, { returnDocument: 'after' });
    assert.equal(after.count, 2);
    const legacy = await col.stubs.findOneAndUpdate({ name: 'a' }, { $inc: { count: 1 } }, { new: true });
    assert.equal(legacy.count, 3);
    // Mongoose's default (and returnDocument: 'before') is the document as it was before the update.
    const before = await col.stubs.findOneAndUpdate({ name: 'a' }, { $inc: { count: 1 } }, { returnDocument: 'before' });
    assert.equal(before.count, 3);
    const byDefault = await col.stubs.findOneAndUpdate({ name: 'a' }, { $inc: { count: 1 } });
    assert.equal(byDefault.count, 4);
    assert.equal(col.docs[0].count, 5);
    assert.equal(await col.stubs.findOneAndUpdate({ name: 'missing' }, { $set: { count: 0 } }, { returnDocument: 'after' }), null);
  });
});
