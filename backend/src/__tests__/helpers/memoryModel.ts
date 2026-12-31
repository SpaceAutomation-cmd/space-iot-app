/**
 * Minimal in-memory stand-in for Mongoose model statics, for unit tests without a database.
 * Supports the query operators used by the controller code: equality, $in, $nin, $ne, $lte, $lt,
 * $gte, $gt, $exists, $elemMatch, $regex (+ $options; an invalid pattern throws, as MongoDB refuses it),
 * top-level $or / $and, dotted paths, and $set (incl. the positional 'array.$' after an $elemMatch
 * filter) / $inc / $unset / $push ($each, $slice) / $addToSet ($each) / $pull updates. Like MongoDB,
 * an equality or $in condition on an array field matches when any element matches. Queries are chainable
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
          case '$in': {
            const wanted = (arg as any[]).map(norm).map(String);
            return (Array.isArray(value) ? value : [value]).some((v) => wanted.includes(String(norm(v))));
          }
          case '$lte': return value !== undefined && norm(value) <= norm(arg);
          case '$lt': return value !== undefined && norm(value) < norm(arg);
          case '$gte': return value !== undefined && norm(value) >= norm(arg);
          case '$gt': return value !== undefined && value !== null && norm(value) > norm(arg);
          case '$ne': return String(norm(value)) !== String(norm(arg));
          case '$nin': return !(arg as any[]).map(norm).map(String).includes(String(norm(value)));
          case '$exists': return arg ? value !== undefined : value === undefined;
          case '$elemMatch': return Array.isArray(value) && value.some((el) => matches(el, arg));
          default: throw new Error(`memoryModel: unsupported operator ${op}`);
        }
      });
    }
    if (cond === null) return value === null || value === undefined;   // MongoDB: null matches missing
    if (Array.isArray(value)) return value.some((v) => String(norm(v)) === String(norm(cond)));   // array contains
    return String(norm(value)) === String(norm(cond));
  });
}

/** Index of the array element the filter's $elemMatch on `arrayPath` selected (positional '$'). */
function positionalIndex(doc: any, filter: Record<string, any>, arrayPath: string): number {
  const cond = filter?.[arrayPath];
  const arr = get(doc, arrayPath);
  if (!Array.isArray(arr) || !cond || typeof cond !== 'object' || !cond.$elemMatch) throw new Error(`memoryModel: positional ${arrayPath}.$ needs an $elemMatch filter`);
  return arr.findIndex((el: any) => matches(el, cond.$elemMatch));
}

export function applyUpdate(doc: any, update: Record<string, any>, filter: Record<string, any> = {}) {
  const ops = Object.keys(update).some((k) => k.startsWith('$')) ? update : { $set: update };
  for (const [rawPath, v] of Object.entries(ops.$set ?? {})) {
    let path = rawPath;
    const pos = path.indexOf('.$');
    if (pos >= 0 && (path.length === pos + 2 || path[pos + 2] === '.')) {
      const arrayPath = path.slice(0, pos);
      path = `${arrayPath}.${positionalIndex(doc, filter, arrayPath)}${path.slice(pos + 2)}`;
    }
    setPath(doc, path, v);
  }
  for (const [path, v] of Object.entries(ops.$push ?? {}) as Array<[string, any]>) {
    const each = v && typeof v === 'object' && Array.isArray(v.$each) ? v.$each : [v];
    let arr = [...(Array.isArray(get(doc, path)) ? get(doc, path) : []), ...each];
    if (v && typeof v === 'object' && typeof v.$slice === 'number') arr = v.$slice < 0 ? arr.slice(v.$slice) : arr.slice(0, v.$slice);
    setPath(doc, path, arr);
  }
  for (const [path, v] of Object.entries(ops.$addToSet ?? {}) as Array<[string, any]>) {
    const each = v && typeof v === 'object' && Array.isArray(v.$each) ? v.$each : [v];
    const arr = [...(Array.isArray(get(doc, path)) ? get(doc, path) : [])];
    for (const el of each) if (!arr.some((x: any) => String(norm(x)) === String(norm(el)))) arr.push(el);
    setPath(doc, path, arr);
  }
  for (const [path, cond] of Object.entries(ops.$pull ?? {}) as Array<[string, any]>) {
    const arr = get(doc, path);
    if (!Array.isArray(arr)) continue;
    const hit = (el: any) => (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)
      ? matches(el, cond) : String(norm(el)) === String(norm(cond)));
    setPath(doc, path, arr.filter((el: any) => !hit(el)));
  }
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
  /** Object-form inclusion projection ({ field: 1, _id: 0 }); string forms stay no-ops. */
  private projection: Record<string, 0 | 1> | null = null;
  constructor(private readonly run: (q: FakeQuery<T>) => T) {}
  sort(spec: Record<string, 1 | -1>) { this.sortSpec = spec; return this; }
  skip(n: number) { this.skipN = n; return this; }
  limit(n: number) { this.limitN = n; return this; }
  select(spec?: unknown) {
    if (spec && typeof spec === 'object' && !Array.isArray(spec)) this.projection = spec as Record<string, 0 | 1>;
    return this;
  }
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
    if (this.projection) out = out.map((d) => this.project(d));
    return out;
  }
  private project(doc: any) {
    const spec = this.projection!;
    const out: any = {};
    for (const [k, on] of Object.entries(spec)) if (on && k !== '_id' && doc[k] !== undefined) out[k] = doc[k];
    if (spec._id !== 0 && doc._id !== undefined) out._id = doc._id;
    return out;
  }
  /** Like Mongoose's QueryCursor: an async iterable over the result (after sort/skip/limit/select). */
  cursor() {
    const load = async (): Promise<unknown> => this;
    return {
      async *[Symbol.asyncIterator]() {
        const all = await load();
        for (const d of (Array.isArray(all) ? all : [])) yield d;
      },
    };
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
    // Like Mongoose: the updated document for { returnDocument: 'after' } (or the legacy { new: true }),
    // the document as it was for { returnDocument: 'before' } / { new: false } / no option.
    findOneAndUpdate: async (filter: any, update: any, options: any = {}) => {
      const doc = col.docs.find((d) => matches(d, filter));
      if (!doc) return null;
      const after = options.returnDocument === 'after' || (options.returnDocument === undefined && options.new === true);
      const before = after ? null : wrap({ ...JSON.parse(JSON.stringify(doc)), ...restoreTypes(doc) });
      applyUpdate(doc, update, filter);
      return after ? doc : before;
    },
    updateOne: async (filter: any, update: any) => {
      const doc = col.docs.find((d) => matches(d, filter));
      if (doc) applyUpdate(doc, update, filter);
      return { matchedCount: doc ? 1 : 0 };
    },
    updateMany: async (filter: any, update: any) => {
      const hit = col.docs.filter((d) => matches(d, filter));
      hit.forEach((d) => applyUpdate(d, update));
      return { matchedCount: hit.length };
    },
    findOneAndDelete: async (filter: Record<string, unknown>) => {
      const i = col.docs.findIndex((d) => matches(d, filter));
      return i >= 0 ? col.docs.splice(i, 1)[0] : null;
    },
    findByIdAndDelete: async (id: unknown) => {
      const i = col.docs.findIndex((d) => String(d._id) === String(id));
      return i >= 0 ? col.docs.splice(i, 1)[0] : null;
    },
    aggregate: async (pipeline: any[]) => aggregate(col.docs, pipeline),
    deleteOne: async (filter: any) => {
      const i = col.docs.findIndex((d) => matches(d, filter));
      if (i >= 0) col.docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
  };
  return col;
}

/**
 * Small aggregation subset: $match, $sort (several keys), $limit and $group with an `_id` of '$field'
 * (or null) and $first / $last / $min / $max / $sum / $avg accumulators over '$field' (or a number for $sum).
 */
function aggregate(docs: any[], pipeline: any[]): any[] {
  let rows = [...docs];
  const val = (doc: any, expr: any) => (typeof expr === 'string' && expr.startsWith('$') ? get(doc, expr.slice(1)) : expr);
  for (const stage of pipeline) {
    const [op, arg] = Object.entries(stage)[0] as [string, any];
    if (op === '$match') rows = rows.filter((d) => matches(d, arg));
    else if (op === '$limit') rows = rows.slice(0, arg);
    else if (op === '$sort') {
      const keys = Object.entries(arg) as Array<[string, 1 | -1]>;
      rows.sort((a, b) => {
        for (const [k, dir] of keys) {
          const x = norm(get(a, k)); const y = norm(get(b, k));
          if (x < y) return -dir;
          if (x > y) return dir;
        }
        return 0;
      });
    } else if (op === '$group') {
      const groups = new Map<string, any[]>();
      for (const d of rows) {
        const key = JSON.stringify(norm(val(d, arg._id)) ?? null);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(d);
      }
      rows = [...groups.values()].map((members) => {
        const out: any = { _id: val(members[0], arg._id) ?? null };
        for (const [field, acc] of Object.entries(arg).filter(([f]) => f !== '_id') as Array<[string, any]>) {
          const [accOp, expr] = Object.entries(acc)[0] as [string, any];
          const vals = members.map((m) => val(m, expr));
          const nums = vals.filter((v) => typeof v === 'number' || v instanceof Date);
          switch (accOp) {
            case '$first': out[field] = vals[0]; break;
            case '$last': out[field] = vals[vals.length - 1]; break;
            case '$min': out[field] = nums.reduce<any>((m, v) => (m === undefined || norm(v) < norm(m) ? v : m), undefined); break;
            case '$max': out[field] = nums.reduce<any>((m, v) => (m === undefined || norm(v) > norm(m) ? v : m), undefined); break;
            case '$sum': out[field] = typeof expr === 'number' ? expr * members.length : nums.reduce((s: number, v) => s + Number(v), 0); break;
            case '$avg': out[field] = nums.length ? nums.reduce((s: number, v) => s + Number(v), 0) / nums.length : null; break;
            default: throw new Error(`memoryModel: unsupported accumulator ${accOp}`);
          }
        }
        return out;
      });
    } else {
      throw new Error(`memoryModel: unsupported aggregation stage ${op}`);
    }
  }
  return rows;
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
