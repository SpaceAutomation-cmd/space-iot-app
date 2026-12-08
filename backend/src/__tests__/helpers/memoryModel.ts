/**
 * Minimal in-memory stand-in for Mongoose model statics, for unit tests without a database.
 * Supports the query operators used by the controller code: equality, $in, $nin, $ne, $lte, $lt,
 * $gte, $gt, $exists, $regex (+ $options; an invalid pattern throws, as MongoDB refuses it), top-level
 * $or / $and, dotted paths, and $set / $inc updates. Queries are chainable
 * (.sort/.skip/.limit/.select/.populate) and awaitable.
 */
import mongoose from 'mongoose';

const get = (obj: any, path: string) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
function setPath(obj: any, path: string, value: unknown) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  o[keys[keys.length - 1]] = value;
}
const norm = (v: any) => (v instanceof Date ? v.getTime() : v instanceof mongoose.Types.ObjectId ? String(v) : v);

export function matches(doc: any, filter: Record<string, any> = {}): boolean {
  return Object.entries(filter).every(([path, cond]) => {
    if (path === '$or') return (cond as Record<string, any>[]).some((f) => matches(doc, f));
    if (path === '$and') return (cond as Record<string, any>[]).every((f) => matches(doc, f));
    const value = get(doc, path);
    if (cond instanceof RegExp) return typeof value === 'string' && cond.test(value);
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
      return Object.entries(cond).every(([op, arg]: [string, any]) => {
        switch (op) {
          case '$regex': {
            const re = arg instanceof RegExp ? arg : new RegExp(String(arg), String(cond.$options ?? ''));
            return typeof value === 'string' && re.test(value);
          }
          case '$options': return true;   // read by $regex
          case '$in': return (arg as any[]).map(norm).map(String).includes(String(norm(value)));
          case '$lte': return value !== undefined && norm(value) <= norm(arg);
          case '$lt': return value !== undefined && norm(value) < norm(arg);
          case '$gte': return value !== undefined && norm(value) >= norm(arg);
          case '$gt': return value !== undefined && value !== null && norm(value) > norm(arg);
          case '$ne': return String(norm(value)) !== String(norm(arg));
          case '$nin': return !(arg as any[]).map(norm).map(String).includes(String(norm(value)));
          case '$exists': return arg ? value !== undefined : value === undefined;
          default: throw new Error(`memoryModel: unsupported operator ${op}`);
        }
      });
    }
    if (cond === null) return value === null || value === undefined;   // MongoDB: null matches missing
    return String(norm(value)) === String(norm(cond));
  });
}

function applyUpdate(doc: any, update: Record<string, any>) {
  const ops = Object.keys(update).some((k) => k.startsWith('$')) ? update : { $set: update };
  for (const [path, v] of Object.entries(ops.$set ?? {})) setPath(doc, path, v);
  for (const [path, v] of Object.entries(ops.$inc ?? {})) setPath(doc, path, (get(doc, path) ?? 0) + (v as number));
  for (const path of Object.keys(ops.$unset ?? {})) {
    const keys = path.split('.');
    const parent = keys.length > 1 ? get(doc, keys.slice(0, -1).join('.')) : doc;
    if (parent && typeof parent === 'object') delete parent[keys[keys.length - 1]];
  }
  doc.updatedAt = new Date();
}

class FakeQuery<T> implements PromiseLike<T> {
  private sortSpec: Record<string, 1 | -1> | null = null;
  private limitN: number | null = null;
  private skipN = 0;
  constructor(private readonly run: (q: FakeQuery<T>) => T) {}
  sort(spec: Record<string, 1 | -1>) { this.sortSpec = spec; return this; }
  skip(n: number) { this.skipN = n; return this; }
  limit(n: number) { this.limitN = n; return this; }
  select() { return this; }
  populate() { return this; }
  lean() { return this; }
  applyListOps(list: any[]) {
    let out = [...list];
    if (this.sortSpec) {
      const [[key, dir]] = Object.entries(this.sortSpec);
      out.sort((a, b) => (norm(get(a, key)) > norm(get(b, key)) ? dir : -dir));
    }
    if (this.skipN > 0) out = out.slice(this.skipN);
    if (this.limitN !== null) out = out.slice(0, this.limitN);
    return out;
  }
  then<R1 = T, R2 = never>(ok?: ((v: T) => R1 | PromiseLike<R1>) | null, fail?: ((e: any) => R2 | PromiseLike<R2>) | null) {
    return Promise.resolve().then(() => this.run(this)).then(ok, fail);
  }
}

export interface MemoryCollection {
  docs: any[];
  uniqueKeys: string[][];
  stubs: Record<string, (...args: any[]) => any>;
}

export function memoryCollection(uniqueKeys: string[][] = []): MemoryCollection {
  const col: MemoryCollection = { docs: [], uniqueKeys, stubs: {} };
  const dupCheck = (doc: any) => {
    for (const keys of col.uniqueKeys) {
      if (keys.some((k) => get(doc, k) === undefined)) continue;
      if (col.docs.some((d) => d !== doc && keys.every((k) => String(norm(get(d, k))) === String(norm(get(doc, k)))))) {
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      }
    }
  };
  const wrap = (doc: any) => {
    Object.defineProperty(doc, 'toJSON', {
      value() {
        const copy = JSON.parse(JSON.stringify({ ...doc }));
        if (copy.controller) delete copy.controller.mqttPasswordHash;
        return copy;
      },
      enumerable: false, configurable: true, writable: true,
    });
    return doc;
  };
  col.stubs = {
    find: (filter: any) => new FakeQuery((q) => q.applyListOps(col.docs.filter((d) => matches(d, filter)))),
    findOne: (filter: any) => new FakeQuery(() => col.docs.find((d) => matches(d, filter)) ?? null),
    findById: (id: any) => new FakeQuery(() => col.docs.find((d) => String(d._id) === String(id)) ?? null),
    exists: async (filter: any) => (col.docs.some((d) => matches(d, filter)) ? { _id: 'x' } : null),
    countDocuments: async (filter: any) => col.docs.filter((d) => matches(d, filter)).length,
    create: async (input: any) => {
      const doc = wrap({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), updatedAt: new Date(), ...JSON.parse(JSON.stringify(input, (_k, v) => v)) , ...restoreTypes(input) });
      dupCheck(doc);
      col.docs.push(doc);
      return doc;
    },
    findOneAndUpdate: async (filter: any, update: any) => {
      const doc = col.docs.find((d) => matches(d, filter));
      if (!doc) return null;
      applyUpdate(doc, update);
      return doc;
    },
    updateOne: async (filter: any, update: any) => {
      const doc = col.docs.find((d) => matches(d, filter));
      if (doc) applyUpdate(doc, update);
      return { matchedCount: doc ? 1 : 0 };
    },
    updateMany: async (filter: any, update: any) => {
      const hit = col.docs.filter((d) => matches(d, filter));
      hit.forEach((d) => applyUpdate(d, update));
      return { matchedCount: hit.length };
    },
    deleteOne: async (filter: any) => {
      const i = col.docs.findIndex((d) => matches(d, filter));
      if (i >= 0) col.docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
  };
  return col;
}

/** Keep Dates and ObjectIds (JSON round-trip would stringify them). */
function restoreTypes(input: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    if (v instanceof Date || v instanceof mongoose.Types.ObjectId) out[k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { ...JSON.parse(JSON.stringify(v)), ...restoreTypes(v) };
  }
  return out;
}

/** Install a collection's stubs onto a Mongoose model; returns a restore function. */
export function installStubs(model: any, col: MemoryCollection): () => void {
  const saved: Record<string, any> = {};
  for (const [name, fn] of Object.entries(col.stubs)) {
    saved[name] = Object.prototype.hasOwnProperty.call(model, name) ? model[name] : undefined;
    model[name] = fn;
  }
  return () => {
    for (const name of Object.keys(col.stubs)) {
      if (saved[name] === undefined) delete model[name]; else model[name] = saved[name];
    }
  };
}

/** Add a document directly (keeps Dates/ObjectIds and adds toJSON). */
export async function seed(col: MemoryCollection, doc: any) {
  return col.stubs.create(doc);
}
