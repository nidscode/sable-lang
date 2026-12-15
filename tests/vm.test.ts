import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Op, disassemble } from '../src/bytecode.ts';
import { compile, run } from '../src/sable.ts';

function output(src: string): string[] {
  const r = run(src, 'test.sb');
  assert.deepEqual(r.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message), []);
  assert.equal(r.runtimeError, null, r.runtimeError?.message);
  return r.output;
}

test('runtime errors carry a stack trace with function names and lines', () => {
  const r = run([
    'fn inner(xs: [int]) -> int {',
    '    return xs[10];',
    '}',
    'fn outer() -> int { return inner([1, 2]); }',
    'fn main() { print(outer()); }',
  ].join('\n'), 'trace.sb');
  assert.ok(r.runtimeError);
  assert.equal(r.runtimeError.message, 'array index 10 out of bounds (length 2)');
  assert.deepEqual(r.runtimeError.frames.map((f) => `${f.name}:${f.line}`),
    ['inner:2', 'outer:4', 'main:5', '<script>:5']);
});

test('step limit stops runaway programs', () => {
  const r = run('fn main() { var i = 0; while true { i += 1; } }', 'loop.sb', { maxSteps: 10_000 });
  assert.match(r.runtimeError?.message ?? '', /step limit of 10000/);
});

test('deep recursion is limited by the frame cap, not the JS stack', () => {
  const src = 'fn depth(n: int) -> int { if n == 0 { return 0; } return 1 + depth(n - 1); }\nfn main() { print(depth(9000)); }';
  assert.deepEqual(output(src), ['9000']);
  const r = run(src, 'deep.sb', { maxFrames: 100 });
  assert.match(r.runtimeError?.message ?? '', /stack overflow/);
});

test('closures capture variables, not values', () => {
  assert.deepEqual(output(`
    fn main() {
      var x = 1;
      let get = fn() -> int { return x; };
      x = 2;
      print(get());
      let set = fn(v: int) { x = v; };
      set(7);
      print(x, get());
    }`), ['2', '7 7']);
});

test('upvalues stay correct after the defining frame returns', () => {
  assert.deepEqual(output(`
    fn pair() -> [fn() -> int] {
      var n = 0;
      let inc = fn() -> int { n += 1; return n; };
      let peek = fn() -> int { return n; };
      return [inc, peek];
    }
    fn main() {
      let p = pair();
      let q = pair();
      p[0](); p[0](); q[0]();
      print(p[1](), q[1]());
    }`), ['2 1']);
});

test('compound assignment evaluates the target expression once', () => {
  assert.deepEqual(output(`
    var calls = 0;
    fn idx() -> int { calls += 1; return 1; }
    fn main() {
      let xs = [10, 20, 30];
      xs[idx()] += 5;
      print(xs, calls);
    }`), ['[10, 25, 30] 1']);
});

test('struct fields are evaluated in source order', () => {
  assert.deepEqual(output(`
    struct P { a: int, b: int }
    var log: [string] = [];
    fn note(s: string, v: int) -> int { push(log, s); return v; }
    fn main() {
      let p = P { b: note("b", 2), a: note("a", 1) };
      print(p, log);
    }`), ['P { a: 1, b: 2 } ["b", "a"]']);
});

test('random() is deterministic for a given seed', () => {
  const src = 'fn main() { print(random(), random()); }';
  const a = run(src, 'r.sb', { seed: 42 }).output;
  const b = run(src, 'r.sb', { seed: 42 }).output;
  const c = run(src, 'r.sb', { seed: 7 }).output;
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('disassembler lists every function and typed opcodes', () => {
  const r = compile('fn add(a: int, b: int) -> int { return a + b; }\nfn half(x: float) -> float { return x / 2.0; }\nfn main() { print(add(1, 2), half(3.0)); }');
  assert.ok(r.program);
  const text = disassemble(r.program);
  for (const name of ['== <script>', '== add (arity 2', '== half (arity 1', 'ADD_I', 'DIV_F', 'CALL_BUILTIN', '; print/2']) {
    assert.ok(text.includes(name), `disassembly should mention ${name}\n${text}`);
  }
});

test('locals captured by a closure are closed, other locals are popped', () => {
  const r = compile('fn main() { let a = 1; let b = 2; { let c = 3; let f = fn() -> int { return c; }; print(f(), a, b); } }');
  assert.ok(r.program);
  const main = r.program.script.constants.find((c) => typeof c === 'object' && c.name === 'main');
  assert.ok(main && typeof main === 'object');
  assert.ok(main.code.includes(Op.CLOSE_UPVAL));
  assert.ok(main.code.includes(Op.POP));
});

test('trace mode reports each executed instruction', () => {
  const lines: string[] = [];
  run('fn main() { print(1 + 2); }', 'trace.sb', { trace: (l) => lines.push(l), write: () => {} });
  assert.ok(lines.some((l) => l.includes('ADD_I')));
  assert.ok(lines.some((l) => l.includes('RETURN')));
});
