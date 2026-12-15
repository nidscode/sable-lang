import { type Obj, type Value, isObj, sizeOf } from './value.ts';

export interface GcStats {
  collections: number;
  objectsAllocated: number;
  bytesAllocated: number;
  objectsFreed: number;
  bytesFreed: number;
  liveObjects: number;
  liveBytes: number;
  peakBytes: number;
}

export interface HeapOptions {
  /** Collect before every allocation. Slow, but flushes out missing roots. */
  stress?: boolean;
  /** Bytes allocated before the first collection (default 1 MiB). */
  threshold?: number;
  /** After a collection, the next one runs at liveBytes * growth (default 2). */
  growth?: number;
}

export type RootMarker = (mark: (v: Value | undefined) => void) => void;

/**
 * A precise, non-moving mark-and-sweep collector over the VM's heap objects.
 *
 * The VM registers a root callback that reports every value it can reach
 * directly: the value stack, call frames, globals and open upvalues. Marking
 * uses an explicit gray worklist (so deep structures cannot overflow the JS
 * stack). Sweeping drops dead objects from the heap's object list and flags
 * them `freed`, which the VM checks on access, so a missing root shows up as
 * a loud internal error instead of silent corruption.
 */
export class Heap {
  roots: RootMarker = () => {};
  readonly stress: boolean;
  private objects: Obj[] = [];
  private bytes = 0;
  private threshold: number;
  private readonly minThreshold: number;
  private readonly growth: number;
  private readonly gray: Obj[] = [];
  private collecting = false;
  private readonly stats = {
    collections: 0,
    objectsAllocated: 0,
    bytesAllocated: 0,
    objectsFreed: 0,
    bytesFreed: 0,
    peakBytes: 0,
  };

  constructor(opts: HeapOptions = {}) {
    this.stress = opts.stress ?? false;
    this.minThreshold = opts.threshold ?? 1 << 20;
    this.threshold = this.minThreshold;
    this.growth = opts.growth ?? 2;
  }

  /**
   * Registers a new object. A collection may run first, so everything the new
   * object points to must already be reachable from the roots.
   */
  alloc<T extends Obj>(obj: T): T {
    const size = sizeOf(obj);
    if (this.stress || this.bytes + size > this.threshold) this.collect();
    this.objects.push(obj);
    this.bytes += size;
    this.stats.objectsAllocated++;
    this.stats.bytesAllocated += size;
    if (this.bytes > this.stats.peakBytes) this.stats.peakBytes = this.bytes;
    return obj;
  }

  /** Records that a live object grew or shrank (e.g. an array push). */
  resized(delta: number): void {
    this.bytes += delta;
    if (delta > 0) this.stats.bytesAllocated += delta;
    if (this.bytes > this.stats.peakBytes) this.stats.peakBytes = this.bytes;
  }

  collect(): void {
    if (this.collecting) return;
    this.collecting = true;
    this.stats.collections++;

    this.roots((v) => {
      if (isObj(v)) this.markObj(v);
    });
    while (this.gray.length > 0) this.blacken(this.gray.pop()!);

    const survivors: Obj[] = [];
    let liveBytes = 0;
    for (const o of this.objects) {
      const size = sizeOf(o);
      if (o.marked) {
        o.marked = false;
        survivors.push(o);
        liveBytes += size;
      } else {
        this.stats.objectsFreed++;
        this.stats.bytesFreed += size;
        free(o);
      }
    }
    this.objects = survivors;
    this.bytes = liveBytes;
    this.threshold = Math.max(this.minThreshold, liveBytes * this.growth);
    this.collecting = false;
  }

  snapshot(): GcStats {
    return { ...this.stats, liveObjects: this.objects.length, liveBytes: this.bytes };
  }

  private markObj(o: Obj): void {
    if (o.marked) return;
    if (o.freed) throw new Error(`GC invariant violated: a reachable ${o.kind} was already freed`);
    o.marked = true;
    this.gray.push(o);
  }

  private markValue(v: Value): void {
    if (isObj(v)) this.markObj(v);
  }

  private blacken(o: Obj): void {
    switch (o.kind) {
      case 'array':
        for (const v of o.items) this.markValue(v);
        break;
      case 'struct':
        for (const v of o.fields) this.markValue(v);
        break;
      case 'closure':
        // Upvalue slots are filled in one by one after the closure is
        // allocated, so a collection can see a partly built closure.
        for (const u of o.upvalues) if (u) this.markObj(u);
        break;
      case 'upvalue':
        // An open upvalue's value lives on the stack, which is a root.
        if (!o.open) this.markValue(o.closed);
        break;
    }
  }
}

/** Marks an object dead and drops its references so stale uses fail fast. */
function free(o: Obj): void {
  o.freed = true;
  switch (o.kind) {
    case 'array': o.items = []; break;
    case 'struct': o.fields = []; break;
    case 'closure': o.upvalues = []; break;
    case 'upvalue': o.closed = null; break;
  }
}
