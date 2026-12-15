# Architecture

```
 text ──lex──► tokens ──parse──► AST ──check──► typed AST ──compile──► Program ──► VM
                │                 │               │                      │          │
           Diagnostic[]     Diagnostic[]     Diagnostic[]           FunctionProto  Heap/GC
```

`src/sable.ts` wires the stages together. Each front-end stage *appends* to a
shared diagnostics list and keeps going, so one run reports as many problems as
possible. Compilation happens only if there are no errors; warnings never block it.

## Front end

**Lexer (`lexer.ts`).** A single pass over the source text that produces tokens
with byte spans. It rejects bad input but keeps going: when it sees `&`, it
reports the error and emits `&&` so the parser does not cascade. `compile()` also
drops parse errors on any line that already has a lexical error.

**Parser (`parser.ts`).** Statements use recursive descent; binary operators
use precedence climbing. On an error the parser records a diagnostic and throws
a private `ParseError`. The nearest block catches it and skips ahead to a
statement boundary (`;`, `}` or a statement keyword at the same brace depth),
or the top level skips ahead to the next item. A `noStruct` flag removes the
ambiguity between struct literals and blocks in `if`/`while`/`for` headers,
using the same rule as Rust.

**Checker (`checker.ts`).** It works in four passes over the module:
1. Declare every struct name, then resolve the fields. Fields can refer to any
   struct, including the one being declared.
2. Declare the signature of every top-level function (hoisting).
3. Check global initializers in source order.
4. Check function bodies.

Expressions are checked *bidirectionally*: `checkExpr(e, expected?)` passes an
optional expected type down, and literals such as `[]` use it. The `error` type
is compatible with everything, so a single mistake does not produce a cascade
of follow-on errors.

The checker writes its results onto the AST for the compiler: `ty` on every
expression, `builtin` on calls to builtins, `index` on field accesses and
struct-literal fields, and `info` on struct literals. Other checks done here:
mutability (`let`, parameters, functions and string elements cannot be
assigned), definite return (`alwaysReturns`, which treats `while true` without a
`break` as non-terminating), `break`/`continue` outside a loop, unused variables,
unreachable code and unused expression results.

## Back end

**Program format (`bytecode.ts`).** A `FunctionProto` holds:
- `code`: a flat `number[]` with operands inline,
- `offsets`: the source offset of each code word, for error locations,
- a constant pool of numbers, strings and nested protos,
- the list of upvalues it captures.

Jumps use absolute targets. A `Program` bundles the script proto with tables of
struct descriptors, globals and types. The types table exists for `TO_STR`.

**Compiler (`compiler.ts`).** A single pass over the typed AST:

- **Slots.** Every frame reserves slot 0 for the callee. Parameters and locals
  get later slots, assigned at compile time.
- **Scopes.** Leaving a scope pops each local, except locals captured by a
  closure: those emit `CLOSE_UPVAL`. `break` and `continue` emit the same
  cleanup for the scopes they jump out of, without changing the compiler's scope
  state.
- **Upvalues** work as in Lua and clox. `resolveUpvalue` walks outward through
  the enclosing functions. Each closure records `(isLocal, index)` pairs. The
  same variable is captured only once per function.
- **Typed opcodes.** The checker already knows every operand type, so `+` on
  ints compiles to `ADD_I`, on floats to `ADD_F`, and on strings to `CONCAT`.
  No opcode checks types at runtime.
- **`print` and `str`.** These compile to `TO_STR t`, where `t` indexes the types
  table. Formatting needs the static type: at runtime the int `3` and the float
  `3.0` are the same JS number.
- **Loops are lowered.** `for i in a..b` becomes hidden locals `$i` and `$end`, a
  condition check, the body (where `i` is re-bound to a fresh local on every
  iteration), and a continue label that increments `$i`. `for x in xs` works the
  same way with `$seq` and `$idx`.
- **Initialization order.** The script first creates a closure for every
  top-level function, then runs the global initializers, then calls `main`.

**VM (`vm.ts`).** The interpreter is a `switch` loop. The hot state (`ip`,
`sp`, `code`, `constants`, `base`) is kept in local variables and written back
to the object only before something that can observe it: a call, an allocation
(which can trigger a GC that scans the stack up to `this.sp`), or an error.

- **Values.** Ints and floats are JS numbers, bools are booleans, strings are JS
  strings, and void is `null`. Arrays, structs, closures and upvalues are heap
  objects. Static typing means values need no tags.
- **Calls.** `CALL argc` pushes a frame whose base points at the callee slot.
  `RETURN` closes any upvalues at or above the base, truncates the stack, and
  pushes the result. Recursion depth is limited by a frame cap, not the JS stack.
- **Upvalues.** While the captured variable's stack slot is live, the upvalue is
  *open* and reads and writes go to `stack[slot]`. When the slot dies, the value
  is copied in and the upvalue is *closed*. Open upvalues are kept in a
  `Map<slot, UpvalueObj>`, so two closures that capture the same variable share
  one upvalue.
- **Runtime errors.** These include division by zero, out-of-bounds indexes,
  `pop` on an empty array, failed `assert`, bad numeric parses, uninitialized
  globals and stack overflow. Each produces a `RuntimeError` with a stack trace
  built from every frame's saved `ip` and the `offsets` table.

## Memory management (`gc.ts`)

The collector is a precise, non-moving mark-and-sweep collector.

- **Roots.** The VM reports the live part of the value stack, every frame's
  closure, the globals and the open upvalues.
- **Mark.** Marking uses an explicit gray worklist, so a 200,000-node linked
  list does not overflow the JS stack (there is a test for this).
- **Sweep.** Surviving objects are unmarked. Dead objects are flagged
  `freed` and *poisoned*: their references are dropped. The VM checks `freed`
  on every object access, and the marker throws if it ever reaches a freed
  object. A missing root therefore fails immediately and loudly; it cannot
  corrupt memory silently.
- **Pacing.** A collection runs when the allocated bytes exceed a threshold,
  which then becomes `max(minimum, live × growth)`. Arrays report growth from
  `push` and shrinkage from `pop`.
- **Allocation discipline.** `heap.alloc` may collect *before* it adds the new
  object, so the object's children must already be reachable. The VM keeps
  operands on the stack until the new object exists. For example, `ARRAY n`
  slices its items, allocates, and only then pops. `CLOSURE` pushes the new
  closure before it captures upvalues, because capturing can allocate.
- **Stress mode.** `gcStress` collects before every allocation. The golden test
  runner runs every program both ways and requires identical output.

The JS engine still owns the underlying memory. A freed Sable object becomes JS
garbage once the VM drops it. The Sable collector decides *when* an object is
dead, enforces it, and accounts for it, which is the part a later native or
WebAssembly backend can reuse.
