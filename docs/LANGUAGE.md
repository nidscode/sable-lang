# Sable language reference (v0.1)

## Lexical structure

- **Comments:** `// to end of line` and `/* block */`. Block comments nest.
- **Identifiers:** `[A-Za-z_][A-Za-z0-9_]*`. Names that start with `_` do not get
  unused-variable warnings.
- **Keywords:** `fn let var struct if else while for in return break continue true false`
- **Integer literals:** `42`, `1_000_000`. The maximum is 2147483647.
- **Float literals:** `3.14`, `1e9`, `2.5e-3`. A float needs a digit after the
  decimal point, so `0..10` is a range and not a float.
- **String literals:** `"..."` with escapes `\n \t \r \0 \\ \" \u{1F600}`. A string
  cannot span lines.

## Types

| Type | Values |
| --- | --- |
| `int` | 32-bit signed integers. `+ - *` wrap on overflow. `/` truncates toward zero. `%` takes the sign of the dividend. Division by zero is a runtime error. |
| `float` | IEEE-754 doubles. `1.0 / 0.0` is `inf`. |
| `bool` | `true`, `false` |
| `string` | Immutable text. `s[i]` gives a one-character string. |
| `void` | Has no value. It is the return type of functions without `->`. |
| `[T]` | A growable array, passed by reference. |
| `fn(A, B) -> R` | A function or closure. `fn(A)` returns void. |
| `Name` | A struct type, passed by reference. Struct types are nominal. |

There are **no implicit conversions**. Use `float(i)`, `int(f)` (which truncates)
and `str(x)`. An `int` and a `float` cannot be added, compared or mixed in any way
until one of them is converted.

`==` and `!=` work on any two values of the same type. Primitives and strings
compare by value. Arrays, structs and functions compare by identity. `< <= > >=`
work on `int`, `float` and `string` (strings compare lexicographically).

## Declarations

```rust
struct Point { x: float, y: float }      // top level only
let LIMIT = 100;                         // immutable global
var counter = 0;                         // mutable global

fn area(w: float, h: float) -> float {   // parameters need types; -> T is the return type
    return w * h;
}
```

Top-level functions are hoisted. They can call each other in any order, and
global initializers can call them. Globals are initialized in source order, so
an initializer can only *name* earlier globals. Reading a global before it is
initialized (for example, through a function call) is a runtime error.

Inside a function:

```rust
let x = 1;            // immutable, type inferred
var y: float = 2.0;   // mutable, with an annotation
fn helper(n: int) -> int { return n * 2; }   // nested function (a closure, can recurse)
```

Every variable must be initialized. You can shadow a name in a nested block but
not in the same block. A function with a non-void return type must return on
every path; the checker verifies this.

## Statements

```rust
x = 5;  x += 1;  xs[i] *= 2;  p.x -= 1.0;   // assignment (a statement, not an expression)
if cond { ... } else if other { ... } else { ... }
while cond { ... }
for i in 0..10 { ... }          // 0 to 9
for i in 1..=10 { ... }         // 1 to 10
for item in array { ... }
for ch in "text" { ... }
break;  continue;  return;  return value;
```

Conditions must be `bool`. The bounds of a range are evaluated once. Each loop
iteration gets a fresh loop variable, so closures created inside the loop
capture different values. `for x in array` re-reads the length on every
iteration, so it sees elements pushed during the loop.

## Expressions

Precedence, from lowest to highest:

| Level | Operators |
| --- | --- |
| 1 | `\|\|` |
| 2 | `&&` |
| 3 | `==` `!=` |
| 4 | `<` `<=` `>` `>=` |
| 5 | `+` `-` |
| 6 | `*` `/` `%` |
| 7 | unary `-` `!` |
| 8 | call `f(x)`, index `a[i]`, field `a.b` |

`&&` and `||` short-circuit. `+` also concatenates two strings.

```rust
[1, 2, 3]                                  // array literal
let empty: [int] = [];                     // an empty array needs a known type
Point { x: 1.0, y: 2.0 }                   // struct literal; all fields required
Point { x, y }                             // shorthand for { x: x, y: y }
fn(a: int, b: int) -> int { return a + b; } // anonymous function
```

The expected type flows into literals. `[]` and lambdas take their type from
annotations, parameter types or `push` targets, for example
`push(grid, [])` where `grid: [[int]]`.

Inside an `if`, `while` or `for` header, `Name {` starts the body and not a
struct literal. Wrap the literal in parentheses: `if p == (Point { x: 0.0, y: 0.0 }) { ... }`.

## Builtins

| Builtin | Signature | Notes |
| --- | --- | --- |
| `print` | `(any...)` | Separates values with spaces and ends with a newline. |
| `len` | `([T] \| string) -> int` | |
| `push` | `([T], T)` | |
| `pop` | `([T]) -> T` | An error if the array is empty. |
| `str` | `(any) -> string` | Uses the same formatting as `print`. |
| `int` | `(int \| float \| string) -> int` | Truncates; errors on a bad string, NaN or an out-of-range value. |
| `float` | `(int \| float \| string) -> float` | |
| `sqrt`, `pow` | `(float) -> float`, `(float, float) -> float` | |
| `floor`, `ceil`, `round` | `(float) -> int` | |
| `abs` | `(int) -> int`, `(float) -> float` | |
| `min`, `max` | `(T, T) -> T` for `int` or `float` | |
| `clock` | `() -> float` | Seconds, monotonic. |
| `random` | `() -> float` | In [0, 1); deterministic per run (xorshift32). |
| `assert` | `(bool)`, `(bool, string)` | |
| `substr` | `(string, int, int) -> string` | Takes `start` up to but not including `end`. |
| `chr`, `ord` | `(int) -> string`, `(string) -> int` | Unicode code points. |
| `join` | `([string], string) -> string` | |
| `split` | `(string, string) -> [string]` | |

A local variable can shadow a builtin's name. A global cannot.

## Program structure

A program is a sequence of top-level `struct`, `fn`, `let` and `var` items.
At startup the runtime creates every function, then runs the global
initializers in order, then calls `fn main()` if the program defines one.
`main` takes no parameters and returns nothing.
