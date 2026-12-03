/**
 * Write tracking over the store's checkpointed top-level state (#91).
 *
 * Every checkpointed field of the Store becomes an accessor. Maps, Sets and arrays are handed out
 * behind a Proxy (the same proxy for as long as the field holds that collection, so identity checks
 * such as the store's index caches keep working). While a job runs (`begin` .. `end`) the proxies
 * record, before anything is handed out or changed, what is needed to put it back:
 *
 * - a Map key's previous value (or that it was absent) the first time the job reads or writes it,
 *   and the key order the first time it deletes or clears;
 * - an array's length before its first append, or its full element list (pointers) before its first
 *   other structural change;
 * - a Set's elements before its first access;
 * - a plain field's previous value;
 * - and the JSON of every object handed out (a Map value, an array element, a plain field), once per
 *   job, keyed by identity. Undo restores those objects in place, so identity and every alias
 *   (the store's lookup indexes) survive a rollback.
 *
 * The rule this relies on is the one the old full capture relied on too: durable state is changed
 * only inside a write job, through references the job obtained from the store. A reference kept
 * from before the job (or taken through a derived index that bypasses the collections) and mutated
 * inside it is not seen. Store indexes that hand out rows therefore resolve them through the map.
 *
 * What a job touched is also what the incremental checkpoint (incremental.ts) has to rewrite: a
 * committed job's recorder is merged into the batch's `Dirty` set. Changes made outside any job
 * through the collections (not through stale references) are kept in `pending` for the next batch.
 */
import type { Store } from "../store.js";

export type Kind = "map" | "set" | "array" | "value";
/** JSON of an object as it was, or a structured clone when it does not serialize. */
type Snap = string | { clone: unknown };
type Held = { v: unknown };
const ABSENT = Symbol("absent");
type MapPrior = Held | typeof ABSENT;

const isObject = (value: unknown): value is object => value !== null && typeof value === "object";

function snap(value: object): Snap {
  try { return JSON.stringify(value); } catch { return { clone: structuredClone(value) }; }
}
function unsnap(value: Snap): unknown {
  return typeof value === "string" ? JSON.parse(value) : structuredClone(value.clone);
}
/** JSON form for change detection (what the checkpoint row holds). */
export function jsonOf(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

/** Put an object's earlier content back into the same object. */
function restoreInPlace(target: object, source: unknown) {
  if (Array.isArray(target)) {
    target.length = 0;
    if (Array.isArray(source)) for (const item of source) target.push(item);
    return;
  }
  const record = target as Record<string, unknown>;
  for (const key of Object.keys(record)) delete record[key];
  if (isObject(source)) Object.assign(record, source);
}

type MapEntry = { priors: Map<unknown, MapPrior>; order?: Array<[unknown, unknown]>; deleted: Set<unknown>; cleared: boolean };
type ArrayEntry = { len?: number; shape?: unknown[] };

/** What one job touched, with what it takes to undo it. */
export class Recorder {
  readonly objects = new Map<object, Snap>();
  readonly maps = new Map<Map<unknown, unknown>, MapEntry>();
  readonly arrays = new Map<unknown[], ArrayEntry>();
  readonly sets = new Map<Set<unknown>, { items: unknown[]; json: string }>();
  readonly values = new Map<string, Held>();
  /** Fields whose collection was replaced: the collection they held first. */
  readonly fields = new Map<string, unknown>();

  get empty(): boolean {
    return !this.objects.size && !this.maps.size && !this.arrays.size && !this.sets.size && !this.values.size && !this.fields.size;
  }

  object(value: unknown) {
    if (isObject(value) && !this.objects.has(value)) this.objects.set(value, snap(value));
  }

  private mapEntry(map: Map<unknown, unknown>): MapEntry {
    let entry = this.maps.get(map);
    if (!entry) this.maps.set(map, entry = { priors: new Map(), deleted: new Set(), cleared: false });
    return entry;
  }

  mapKey(map: Map<unknown, unknown>, key: unknown) {
    const entry = this.mapEntry(map);
    if (entry.priors.has(key)) return;
    if (!map.has(key)) { entry.priors.set(key, ABSENT); return; }
    const value = map.get(key);
    this.object(value);
    entry.priors.set(key, { v: value });
  }

  mapOrder(map: Map<unknown, unknown>) {
    const entry = this.mapEntry(map);
    entry.order ??= [...map];
    return entry;
  }

  arrayAppend(array: unknown[]) {
    let entry = this.arrays.get(array);
    if (!entry) this.arrays.set(array, entry = {});
    if (entry.shape === undefined && entry.len === undefined) entry.len = array.length;
  }

  arrayShape(array: unknown[]) {
    let entry = this.arrays.get(array);
    if (!entry) this.arrays.set(array, entry = {});
    entry.shape ??= entry.len === undefined ? array.slice() : array.slice(0, entry.len);
  }

  element(array: unknown[], value: object) {
    if (!this.arrays.has(array)) this.arrays.set(array, {});
    this.object(value);
  }

  set(set: Set<unknown>) {
    if (this.sets.has(set)) return;
    const items = [...set];
    for (const item of items) this.object(item);
    this.sets.set(set, { items, json: jsonOf(items) });
  }

  value(field: string, value: unknown) {
    if (this.values.has(field)) return;
    this.object(value);
    this.values.set(field, { v: value });
  }

  field(field: string, previous: unknown) {
    if (!this.fields.has(field)) this.fields.set(field, previous);
  }

  /** JSON a map key held before this job (ABSENT when it did not exist). */
  priorJson(entry: MapPrior): string | typeof ABSENT {
    if (entry === ABSENT) return ABSENT;
    if (!isObject(entry.v)) return jsonOf(entry.v);
    const snapshot = this.objects.get(entry.v);
    return typeof snapshot === "string" ? snapshot : jsonOf(snapshot ? snapshot.clone : entry.v);
  }
}

/**
 * The checkpoint rows a batch has to rewrite. Priors (the JSON a row held when the batch started)
 * let unchanged entries be skipped; `undefined` means "unknown, always write".
 */
export class Dirty {
  /** Maps rewritten whole (cleared or replaced). */
  readonly reset = new Set<string>();
  readonly keys = new Map<string, Map<unknown, string | typeof ABSENT | undefined>>();
  /** Keys deleted at some point: present again means they moved to the end of the map. */
  readonly moved = new Map<string, Set<unknown>>();
  readonly arrays = new Set<string>();
  /** Array elements handed out, with their JSON at the start of the batch. */
  readonly elements = new Map<object, string | undefined>();
  /** Sets and plain fields, with their JSON at the start of the batch. */
  readonly others = new Map<string, string | undefined>();

  get empty(): boolean {
    return !this.reset.size && !this.keys.size && !this.moved.size && !this.arrays.size && !this.others.size;
  }

  key(field: string, key: unknown, prior: string | typeof ABSENT | undefined) {
    let keys = this.keys.get(field);
    if (!keys) this.keys.set(field, keys = new Map());
    if (!keys.has(key)) keys.set(key, prior);
  }

  move(field: string, key: unknown) {
    let moved = this.moved.get(field);
    if (!moved) this.moved.set(field, moved = new Set());
    moved.add(key);
  }

  other(field: string, prior: string | undefined) {
    if (!this.others.has(field)) this.others.set(field, prior);
  }

  /** Add everything from `other` that this set does not already know (earlier priors win). */
  absorb(other: Dirty) {
    for (const field of other.reset) this.reset.add(field);
    for (const [field, keys] of other.keys) for (const [key, prior] of keys) this.key(field, key, prior);
    for (const [field, keys] of other.moved) for (const key of keys) this.move(field, key);
    for (const field of other.arrays) this.arrays.add(field);
    for (const [element, prior] of other.elements) if (!this.elements.has(element)) this.elements.set(element, prior);
    for (const [field, prior] of other.others) this.other(field, prior);
  }
}

export const isAbsent = (value: unknown): value is typeof ABSENT => value === ABSENT;

const TRACKER = Symbol.for("phone-proctor.store-tracker");
const INDEX = /^(?:0|[1-9]\d{0,9})$/;
/** Array methods that never hand out an element: always served by the plain array. */
const OPAQUE = new Set(["includes", "indexOf", "lastIndexOf", "join", "keys", "toString", "toLocaleString"]);
/** Array methods served by the plain array when no job is recording (fast read path). */
const READERS = new Set(["forEach", "map", "filter", "find", "findIndex", "findLast", "findLastIndex", "some", "every", "reduce",
  "reduceRight", "slice", "concat", "at", "flat", "flatMap", "entries", "values", "toSorted", "toReversed", "toSpliced", "with"]);

/** The tracker installed on a store, if any. */
export function trackerOf(store: Store): StoreTracker | undefined {
  return (store as unknown as Record<symbol, StoreTracker | undefined>)[TRACKER];
}

export class StoreTracker {
  /** The job being recorded, if any. */
  recorder?: Recorder;
  /** Changes made through the collections outside any job, for the next batch. */
  pending = new Dirty();
  /**
   * Called before every change through the tracked fields and collections; throwing refuses it. The
   * durable store refuses changes from the async context of a write job that already settled (#131).
   */
  guard?: () => void;
  private raw = new Map<string, unknown>();
  private kinds = new Map<string, Kind>();
  private proxies = new WeakMap<object, object>();
  private unwrapped = new WeakMap<object, object>();
  private owner = new WeakMap<object, string>();

  constructor(private store: Store, private excluded: ReadonlySet<string>) {}

  /** Replace the store's checkpointed fields with tracking accessors. */
  install(): this {
    trackerOf(this.store)?.uninstall();
    const target = this.store as unknown as Record<string, unknown>;
    for (const field of Object.keys(target)) {
      if (this.excluded.has(field)) continue;
      this.adopt(field, target[field]);
      Object.defineProperty(target, field, {
        configurable: true, enumerable: true,
        get: () => this.read(field),
        set: (value: unknown) => this.write(field, value),
      });
    }
    Object.defineProperty(target, TRACKER, { value: this, configurable: true, enumerable: false, writable: true });
    return this;
  }

  /** Put plain fields back (the store keeps working untracked). */
  uninstall() {
    const target = this.store as unknown as Record<string | symbol, unknown>;
    if (target[TRACKER] !== this) return;
    for (const [field, value] of this.raw) {
      Object.defineProperty(target, field, { value, configurable: true, enumerable: true, writable: true });
    }
    delete target[TRACKER];
    this.recorder = undefined;
  }

  fields(): string[] { return [...this.raw.keys()]; }
  kind(field: string): Kind | undefined { return this.kinds.get(field); }
  /** The field's value without a proxy and without recording anything. */
  current(field: string): unknown { return this.raw.get(field); }
  /** The plain collection behind a proxy (or the value itself). */
  plain<T>(value: T): T { return (isObject(value) ? (this.unwrapped.get(value) as T | undefined) : undefined) ?? value; }

  begin(): Recorder { return this.recorder = new Recorder(); }
  end() { this.recorder = undefined; }

  private adopt(field: string, value: unknown) {
    const plain = this.plain(value);
    this.raw.set(field, plain);
    this.kinds.set(field, plain instanceof Map ? "map" : plain instanceof Set ? "set" : Array.isArray(plain) ? "array" : "value");
    if (isObject(plain)) this.owner.set(plain, field);
  }

  private read(field: string): unknown {
    const value = this.raw.get(field);
    const kind = this.kinds.get(field);
    if (kind === "value") {
      if (this.recorder && isObject(value)) this.recorder.value(field, value);
      return value;
    }
    return this.proxy(value as object, kind!);
  }

  private write(field: string, value: unknown) {
    this.guard?.();
    const kind = this.kinds.get(field);
    const previous = this.raw.get(field);
    const recorder = this.recorder;
    if (recorder) {
      if (kind === "value") recorder.value(field, previous);
      else recorder.field(field, previous);
    } else this.markReplaced(field, kind!);
    this.adopt(field, value);
    // A different kind of value (should not happen): rewrite it whole either way.
    if (this.kinds.get(field) !== kind && !recorder) this.markReplaced(field, this.kinds.get(field)!);
  }

  private markReplaced(field: string, kind: Kind) {
    if (kind === "map") this.pending.reset.add(field);
    else if (kind === "array") this.pending.arrays.add(field);
    else this.pending.other(field, undefined);
  }

  private proxy(value: object, kind: Kind): object {
    let proxy = this.proxies.get(value);
    if (proxy) return proxy;
    proxy = kind === "map" ? this.mapProxy(value as Map<unknown, unknown>)
      : kind === "set" ? this.setProxy(value as Set<unknown>)
      : this.arrayProxy(value as unknown[]);
    this.proxies.set(value, proxy);
    this.unwrapped.set(proxy, value);
    return proxy;
  }

  private field(collection: object): string | undefined { return this.owner.get(collection); }

  private mapProxy(map: Map<unknown, unknown>): object {
    const tracker = this;
    const pendingKey = (key: unknown) => { const field = tracker.field(map); if (field) tracker.pending.key(field, key, undefined); };
    let proxy: Map<unknown, unknown>;
    const iterate = function* (yieldKind: "values" | "entries") {
      for (const [key, value] of map) {
        tracker.recorder?.mapKey(map, key);
        yield yieldKind === "values" ? value : [key, value];
      }
    };
    const methods: Record<string | symbol, unknown> = {
      get(key: unknown) { tracker.recorder?.mapKey(map, key); return map.get(key); },
      set(key: unknown, value: unknown) {
        tracker.guard?.();
        const recorder = tracker.recorder;
        if (recorder) recorder.mapKey(map, key); else pendingKey(key);
        map.set(key, tracker.plain(value));
        return proxy;
      },
      delete(key: unknown) {
        if (!map.has(key)) return false;
        tracker.guard?.();
        const recorder = tracker.recorder;
        if (recorder) { recorder.mapKey(map, key); recorder.mapOrder(map).deleted.add(key); } else {
          const field = tracker.field(map);
          if (field) { tracker.pending.key(field, key, undefined); tracker.pending.move(field, key); }
        }
        return map.delete(key);
      },
      clear() {
        if (!map.size) return;
        tracker.guard?.();
        const recorder = tracker.recorder;
        if (recorder) recorder.mapOrder(map).cleared = true; else {
          const field = tracker.field(map);
          if (field) tracker.pending.reset.add(field);
        }
        map.clear();
      },
      has(key: unknown) { return map.has(key); },
      keys() { return map.keys(); },
      values() { return tracker.recorder ? iterate("values") : map.values(); },
      entries() { return tracker.recorder ? iterate("entries") : map.entries(); },
      [Symbol.iterator]() { return tracker.recorder ? iterate("entries") : map[Symbol.iterator](); },
      forEach(callback: (value: unknown, key: unknown, owner: unknown) => void, thisArg?: unknown) {
        for (const [key, value] of map) {
          tracker.recorder?.mapKey(map, key);
          callback.call(thisArg, value, key, proxy);
        }
      },
    };
    proxy = new Proxy(map, {
      get(target, property) {
        if (property === "size") return target.size;
        if (Object.prototype.hasOwnProperty.call(methods, property)) return methods[property];
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return proxy;
  }

  private setProxy(set: Set<unknown>): object {
    const tracker = this;
    let proxy: Set<unknown>;
    const touch = (mutating: boolean) => {
      if (mutating) tracker.guard?.();
      const recorder = tracker.recorder;
      if (recorder) recorder.set(set);
      else if (mutating) { const field = tracker.field(set); if (field) tracker.pending.other(field, undefined); }
    };
    const methods: Record<string | symbol, unknown> = {
      add(value: unknown) { if (!set.has(value)) { touch(true); set.add(tracker.plain(value)); } return proxy; },
      delete(value: unknown) { if (!set.has(value)) return false; touch(true); return set.delete(value); },
      clear() { if (set.size) { touch(true); set.clear(); } },
      has(value: unknown) { return set.has(value); },
      keys() { touch(false); return set.keys(); },
      values() { touch(false); return set.values(); },
      entries() { touch(false); return set.entries(); },
      [Symbol.iterator]() { touch(false); return set[Symbol.iterator](); },
      forEach(callback: (value: unknown, key: unknown, owner: unknown) => void, thisArg?: unknown) {
        touch(false);
        for (const value of set) callback.call(thisArg, value, value, proxy);
      },
    };
    proxy = new Proxy(set, {
      get(target, property) {
        if (property === "size") return target.size;
        if (Object.prototype.hasOwnProperty.call(methods, property)) return methods[property];
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return proxy;
  }

  private arrayProxy(array: unknown[]): object {
    const tracker = this;
    const pending = () => { const field = tracker.field(array); if (field) tracker.pending.arrays.add(field); };
    const shape = () => { tracker.guard?.(); const recorder = tracker.recorder; if (recorder) recorder.arrayShape(array); else pending(); };
    const removed = <T>(items: T): T => {
      const recorder = tracker.recorder;
      if (recorder) for (const item of (Array.isArray(items) ? items : [items])) if (isObject(item)) recorder.element(array, item);
      return items;
    };
    const plainOf = (items: unknown[]) => items.map((item) => tracker.plain(item));
    const reorder = (name: "sort" | "reverse" | "fill" | "copyWithin") => function (this: unknown, ...args: unknown[]) {
      tracker.guard?.();
      const recorder = tracker.recorder;
      if (recorder) for (const item of array) if (isObject(item)) recorder.element(array, item);
      shape();
      (array[name] as (...a: unknown[]) => unknown).apply(array, args);
      return this;
    };
    const mutators: Record<string, unknown> = {
      push(...items: unknown[]) {
        tracker.guard?.();
        const recorder = tracker.recorder;
        if (recorder) recorder.arrayAppend(array); else pending();
        return array.push(...plainOf(items));
      },
      pop() { if (!array.length) return undefined; shape(); return removed(array.pop()); },
      shift() { if (!array.length) return undefined; shape(); return removed(array.shift()); },
      unshift(...items: unknown[]) { shape(); return array.unshift(...plainOf(items)); },
      splice(...args: unknown[]) {
        shape();
        const rest = args.length > 2 ? plainOf(args.slice(2)) : [];
        return removed(args.length === 0 ? array.splice(0, 0) : args.length === 1 ? array.splice(args[0] as number)
          : array.splice(args[0] as number, args[1] as number, ...rest));
      },
      sort: reorder("sort"), reverse: reorder("reverse"), fill: reorder("fill"), copyWithin: reorder("copyWithin"),
    };
    const fast = new Map<string, unknown>();
    const plainMethod = (name: string) => {
      let bound = fast.get(name);
      if (!bound) fast.set(name, bound = (array as unknown as Record<string, (...a: unknown[]) => unknown>)[name].bind(array));
      return bound;
    };
    const plainIterator = () => array[Symbol.iterator]();
    let mutatorProxy: object;
    const handler: ProxyHandler<unknown[]> = {
      get(target, property, receiver) {
        if (typeof property === "string") {
          if (INDEX.test(property)) {
            const value = target[property as unknown as number];
            const recorder = tracker.recorder;
            if (recorder && isObject(value)) recorder.element(target, value);
            return value;
          }
          if (property === "length") return target.length;
          if (Object.prototype.hasOwnProperty.call(mutators, property)) return mutators[property];
          if (OPAQUE.has(property) || (!tracker.recorder && READERS.has(property))) return plainMethod(property);
        } else if (property === Symbol.iterator && !tracker.recorder) return plainIterator;
        // Everything else runs on the proxy, so each element it reads is recorded.
        return Reflect.get(target, property, receiver);
      },
      set(target, property, value) {
        shape();
        return Reflect.set(target, property, tracker.plain(value));
      },
      deleteProperty(target, property) {
        shape();
        return Reflect.deleteProperty(target, property);
      },
      defineProperty(target, property, descriptor) {
        shape();
        return Reflect.defineProperty(target, property, descriptor);
      },
    };
    mutatorProxy = new Proxy(array, handler);
    return mutatorProxy;
  }

  /**
   * Undo one job: fields, collections and handed-out objects go back to how the job found them.
   * Jobs are undone newest first when a whole batch fails.
   */
  undo(recorder: Recorder) {
    for (const [object, snapshot] of recorder.objects) restoreInPlace(object, unsnap(snapshot));
    for (const [field, previous] of recorder.fields) this.adopt(field, previous);
    for (const [map, entry] of recorder.maps) {
      if (entry.order) {
        map.clear();
        for (const [key, value] of entry.order) {
          const prior = entry.priors.get(key);
          if (prior === ABSENT) continue;
          map.set(key, prior ? prior.v : value);
        }
      } else {
        for (const [key, prior] of entry.priors) {
          if (prior === ABSENT) map.delete(key);
          else map.set(key, prior.v);
        }
      }
    }
    for (const [array, entry] of recorder.arrays) {
      if (entry.shape) {
        array.length = 0;
        for (const item of entry.shape) array.push(item);
      } else if (entry.len !== undefined) array.length = entry.len;
    }
    for (const [set, { items }] of recorder.sets) {
      set.clear();
      for (const item of items) set.add(item);
    }
    for (const [field, held] of recorder.values) this.adopt(field, held.v);
  }

  /** The store fields a job touched: what undoing it can change (derived indexes over them are stale). */
  touched(recorder: Recorder): Set<string> {
    const out = new Set<string>([...recorder.fields.keys(), ...recorder.values.keys()]);
    for (const collection of [...recorder.maps.keys(), ...recorder.arrays.keys(), ...recorder.sets.keys()]) {
      const field = this.field(collection);
      if (field) out.add(field);
    }
    return out;
  }

  /** What a committed job changed, as checkpoint rows to rewrite. */
  absorb(recorder: Recorder, into: Dirty) {
    for (const [field] of recorder.fields) {
      const kind = this.kinds.get(field);
      if (kind === "map") into.reset.add(field);
      else if (kind === "array") into.arrays.add(field);
      else into.other(field, undefined);
    }
    for (const [map, entry] of recorder.maps) {
      const field = this.field(map);
      if (!field) continue;
      if (entry.cleared) into.reset.add(field);
      for (const [key, prior] of entry.priors) into.key(field, key, recorder.priorJson(prior));
      for (const key of entry.deleted) into.move(field, key);
    }
    for (const [array] of recorder.arrays) {
      const field = this.field(array);
      if (field) into.arrays.add(field);
    }
    for (const [object, snapshot] of recorder.objects) {
      if (!into.elements.has(object)) into.elements.set(object, typeof snapshot === "string" ? snapshot : undefined);
    }
    for (const [set, { json }] of recorder.sets) {
      const field = this.field(set);
      if (field) into.other(field, json);
    }
    for (const [field, held] of recorder.values) {
      const snapshot = isObject(held.v) ? recorder.objects.get(held.v) : jsonOf(held.v);
      into.other(field, typeof snapshot === "string" ? snapshot : undefined);
    }
  }
}
