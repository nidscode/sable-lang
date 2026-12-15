# Sable

Sable is a small, statically typed programming language with a complete
implementation pipeline, written in TypeScript with no runtime dependencies:

```
source ─► lexer ─► parser ─► type checker ─► bytecode compiler ─► stack VM + mark-and-sweep GC
```

It is meant to grow into a real language. It is not a toy interpreter. Every stage reports
precise, multi-error diagnostics, the VM runs real programs at ~80–95 million
instructions per second on Node, and the garbage collector is tested in a
stress mode that collects before *every* allocation.

```rust
struct Point { x: float, y: float }

fn counter() -> fn() -> int {
    var n = 0;
    return fn() -> int { n += 1; return n; };
}

fn main() {
    let next = counter();
    next();
    print("count:", next());                       // count: 2

    let p = Point { x: 3.0, y: 4.0 };
    print(p, sqrt(p.x * p.x + p.y * p.y));         // Point { x: 3.0, y: 4.0 } 5.0

    var squares: [int] = [];
    for i in 1..=5 { push(squares, i * i); }
    print(squares);                                // [1, 4, 9, 16, 25]
}
```

```
$ node src/cli.ts run oops.sb
error: mismatched types: expected float, found int
 --> oops.sb:2:24
  |
2 |     let ratio: float = 10;
  |                        ^^
  = note: ints never convert to floats implicitly; use float(x) or write a decimal point (1.0)
```

## Features

**Language** ([full reference](docs/LANGUAGE.md))
- Types: `int` (32-bit, wrapping), `float`, `bool`, `string`, arrays `[T]`,
  function types `fn(T) -> U`, and nominal `struct`s (including recursive ones)
- Immutable `let` and mutable `var` bindings, block scoping and shadowing
- First-class functions, anonymous `fn` expressions and closures that capture
  variables by reference (a fresh loop variable per iteration)
- `if`/`else`, `while`, `for x in a..b`, `for x in a..=b`, `for x in array/string`,
  `break`, `continue`, compound assignment (`+=`, `-=` …)
- Top-level functions are hoisted (mutual recursion just works); globals are
  initialized in order, and reading one too early is a clear runtime error
- 23 builtins: `print len push pop str int float sqrt floor ceil round abs min
  max pow clock random assert substr chr ord join split`

**Compiler**
- Hand-written lexer and recursive-descent / precedence-climbing parser with
  error recovery, so one run reports every syntax error, not just the first
- Bidirectional type checker: expected types flow into literals, so
  `let xs: [[int]] = []; push(xs, []);` type-checks without inference variables
- Diagnostics with source excerpts, caret underlines, help notes and
  "did you mean …?" suggestions; warnings for unused variables, unreachable code
  and discarded expression results; definite-return analysis
- Single-pass bytecode compiler with typed opcodes (`ADD_I` vs `ADD_F`),
  compile-time slot resolution and Lua-style upvalues

**Runtime**
- Stack-based VM with 50 opcodes, call frames, open/closed upvalues and stack
  traces on every runtime error
- Precise, non-moving mark-and-sweep garbage collector with adaptive pacing, an
  explicit gray worklist (no recursion), heap statistics, and use-after-free
  detection (swept objects are poisoned and flagged)
- Instruction tracing, step limits, deterministic `random()`, and a disassembler

## Quick start

Requires Node.js 22.18 or newer (Node runs the TypeScript sources directly, so there is no build step).

```sh
git clone https://github.com/nidscode/sable-lang.git
cd sable-lang
npm install            # dev tools only: TypeScript for type-checking
node src/cli.ts run examples/tour.sb
```

```
sable run <file.sb>      [--gc-stress] [--gc-stats] [--gc-threshold N] [--max-steps N] [--trace]
sable check <file.sb>    type-check without running
sable disasm <file.sb>   print the bytecode
sable tokens <file.sb>   print the token stream
sable ast <file.sb>      print the syntax tree as JSON
```

`npm link` installs a `sable` command that runs `bin/sable.mjs`.

```
$ node src/cli.ts disasm examples/hello.sb
== <script> (arity 0, 0 upvalues, 11 words) ==
0000    1  CLOSURE        0        ; <fn main>
0002    1  SET_GLOBAL     0        ; main
0004    1  GET_GLOBAL     0        ; main
...
```

## Project layout

| Path | What it is |
| --- | --- |
| `src/lexer.ts` | Tokens, string escapes, nested comments, literal validation |
| `src/parser.ts` | Recursive descent + precedence climbing, error recovery, AST (`src/ast.ts`) |
| `src/checker.ts` | Name resolution, bidirectional type checking, flow checks, warnings |
| `src/compiler.ts` | AST → bytecode, scopes, upvalue resolution, loop lowering |
| `src/bytecode.ts` | Instruction set, function prototypes, disassembler |
| `src/vm.ts` | The interpreter loop, calls, closures, runtime errors |
| `src/gc.ts`, `src/value.ts` | Heap objects and the mark-and-sweep collector |
| `src/builtins.ts` | Runtime side of the builtin functions |
| `src/sable.ts`, `src/cli.ts` | Public API and command-line driver |
| `tests/` | Unit tests and golden programs |
| `bench/` | Benchmark programs and runner |
| `docs/` | [Language reference](docs/LANGUAGE.md) and [architecture notes](docs/ARCHITECTURE.md) |

## Testing

```sh
npm test            # unit tests + golden programs
npm run typecheck   # tsc --noEmit over src, tests and bench
npm run bench       # benchmark programs
```

Golden tests live in `tests/programs/**.sb` and describe their own expected
behavior in comments, in the style of Crafting Interpreters' test suite:

```rust
print(xs[3]);        // runtime error: array index 3 out of bounds
let a: int = "hi";   // error: expected int, found string
print(1 + 2);        // expect: 3
```

Every golden program that compiles is run twice, once normally and once with the
GC in stress mode, and both runs must produce identical output. A missing GC
root fails loudly instead of corrupting a later test.

## Benchmarks

`npm run bench` on a laptop, Node 26:

| Program | What it stresses | Time | Instructions/s |
| --- | --- | --- | --- |
| `fib.sb` (fib 27) | calls and returns | ~90 ms | ~78 M |
| `sieve.sb` (primes < 1,000,000) | array indexing, loops | ~670 ms | ~88 M |
| `trees.sb` (binary trees, depth 12) | allocation and GC | ~180 ms | ~36 M |
| `strings.sb` | split/join, string compare | ~30 ms | ~27 M |

## Roadmap

This repository is at **milestone 1: a complete, tested pipeline**. Planned next:

1. **Type system II.** Generic functions and structs, enums with `match` and
   exhaustiveness checking, optional types in place of null, and methods
   (`impl` blocks).
2. **Modules and a standard library.** `import`, hash maps, a string builder,
   file I/O behind capabilities, and a REPL.
3. **Performance.** Constant folding and dead-code elimination, superinstructions or a
   register VM, global-call specialization, and benchmarks tracked in CI.
4. **Memory.** A generational or incremental collector, heap snapshots, and
   allocation profiling.
5. **Tooling.** A language server (diagnostics, hover types, go-to-definition),
   a formatter, and editor syntax highlighting.
6. **A second backend.** Compile to WebAssembly and run on WasmGC.

### Known limitations

- There are no maps, enums or optionals yet. Every value is always initialized.
- `int` is 32-bit and wraps silently on overflow. Checked arithmetic is planned.
- Strings index by UTF-16 code unit.
- Builtins cannot be passed as values. Wrap them in a lambda.

## License

MIT. See [LICENSE](LICENSE).
