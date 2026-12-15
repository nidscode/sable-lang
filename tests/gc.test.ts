import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StructDesc } from '../src/bytecode.ts';
import { Heap } from '../src/gc.ts';
import { run } from '../src/sable.ts';
import { ArrayObj, StructObj, type Value } from '../src/value.ts';

const NODE: StructDesc = { name: 'Node', fields: ['next'] };

test('heap: unreachable objects are freed, reachable ones survive', () => {
  const heap = new Heap();
  const roots: Value[] = [];
  heap.roots = (mark) => roots.forEach(mark);

  const kept = heap.alloc(new ArrayObj([]));
  const child = heap.alloc(new ArrayObj([1, 2]));
  kept.items.push(child);
  const garbage = heap.alloc(new ArrayObj([3]));
  roots.push(kept);

  heap.collect();
  assert.equal(kept.freed, false);
  assert.equal(child.freed, false);
  assert.equal(garbage.freed, true);
  assert.equal(kept.marked, false, 'marks are cleared after a collection');
  assert.equal(heap.snapshot().liveObjects, 2);
});

test('heap: cycles are collected once unreachable', () => {
  const heap = new Heap();
  let root: Value = null;
  heap.roots = (mark) => mark(root);

  const a = heap.alloc(new StructObj(NODE, [null]));
  const b = heap.alloc(new StructObj(NODE, [a]));
  a.fields[0] = b;
  root = a;
  heap.collect();
  assert.equal(heap.snapshot().liveObjects, 2);

  root = null;
  heap.collect();
  assert.equal(a.freed && b.freed, true);
  assert.equal(heap.snapshot().liveObjects, 0);
});

test('heap: marking a long chain does not overflow the JS stack', () => {
  const heap = new Heap({ threshold: 1 << 30 });
  let head: Value = null;
  heap.roots = (mark) => mark(head);
  for (let i = 0; i < 200_000; i++) head = heap.alloc(new StructObj(NODE, [head]));
  heap.collect();
  assert.equal(heap.snapshot().liveObjects, 200_000);
});

test('heap: the threshold adapts to the live size', () => {
  const heap = new Heap({ threshold: 1000 });
  const live: Value[] = [];
  heap.roots = (mark) => live.forEach(mark);
  for (let i = 0; i < 100; i++) live.push(heap.alloc(new ArrayObj([])));
  const stats = heap.snapshot();
  assert.ok(stats.collections >= 1);
  assert.equal(stats.objectsFreed, 0);
  assert.equal(stats.liveObjects, 100);
});

test('heap: a missing root is detected instead of corrupting memory', () => {
  const heap = new Heap();
  const a = heap.alloc(new ArrayObj([]));
  heap.collect(); // nothing is rooted, so `a` is freed
  heap.roots = (mark) => mark(a); // ...and then becomes reachable again: a GC bug
  assert.throws(() => heap.collect(), /GC invariant violated/);
});

const TREES = `
struct Tree { kids: [Tree] }
fn build(d: int) -> Tree {
  if d == 0 { return Tree { kids: [] }; }
  return Tree { kids: [build(d - 1), build(d - 1)] };
}
fn count(t: Tree) -> int { var n = 1; for k in t.kids { n += count(k); } return n; }
fn main() {
  let keep = build(6);
  var total = 0;
  for _ in 0..30 { total += count(build(5)); }
  print(count(keep), total);
}`;

test('vm: garbage from a running program is reclaimed', () => {
  const r = run(TREES, 'trees.sb', { gcThreshold: 8 * 1024 });
  assert.deepEqual(r.output, ['127 1890']);
  assert.ok(r.gc);
  assert.ok(r.gc.collections > 5, `expected several collections, got ${r.gc.collections}`);
  assert.ok(r.gc.objectsFreed > r.gc.objectsAllocated / 2, 'most short-lived trees should be freed');
  // Peak heap stays far below the total ever allocated.
  assert.ok(r.gc.peakBytes < r.gc.bytesAllocated / 3, `peak ${r.gc.peakBytes} vs allocated ${r.gc.bytesAllocated}`);
});

test('vm: stress mode (collect on every allocation) gives the same results', () => {
  const normal = run(TREES, 'trees.sb');
  const stressed = run(TREES, 'trees.sb', { gcStress: true });
  assert.deepEqual(stressed.output, normal.output);
  assert.equal(stressed.runtimeError, null);
  assert.ok((stressed.gc?.collections ?? 0) > 1000);
});

test('vm: closed upvalues keep their values alive across collections', () => {
  const r = run(`
    fn makeList() -> fn() -> [string] {
      let items = ["a", "b"];
      return fn() -> [string] { return items; };
    }
    fn churn() { for i in 0..200 { let junk = [i, i, i]; assert(len(junk) == 3); } }
    fn main() {
      let get = makeList();
      churn();
      push(get(), "c");
      churn();
      print(get());
    }`, 'upvals.sb', { gcStress: true });
  assert.equal(r.runtimeError, null, r.runtimeError?.message);
  assert.deepEqual(r.output, ['["a", "b", "c"]']);
});
