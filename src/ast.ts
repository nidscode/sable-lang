import type { Span } from './span.ts';
import type { StructInfo, Type } from './types.ts';

// ---------------------------------------------------------------- types

export type TypeExpr =
  | { kind: 'NamedType'; name: string; span: Span }
  | { kind: 'ArrayType'; elem: TypeExpr; span: Span }
  | { kind: 'FnType'; params: TypeExpr[]; ret: TypeExpr | null; span: Span };

// ---------------------------------------------------------------- expressions

interface ExprBase {
  span: Span;
  /** Static type, filled in by the checker. */
  ty?: Type;
}

export interface IntLit extends ExprBase { kind: 'Int'; value: number }
export interface FloatLit extends ExprBase { kind: 'Float'; value: number }
export interface StringLit extends ExprBase { kind: 'String'; value: string }
export interface BoolLit extends ExprBase { kind: 'Bool'; value: boolean }
export interface Ident extends ExprBase { kind: 'Ident'; name: string }
export interface Unary extends ExprBase { kind: 'Unary'; op: '-' | '!'; operand: Expr }

export type BinOp = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||';
export interface Binary extends ExprBase { kind: 'Binary'; op: BinOp; left: Expr; right: Expr; opSpan: Span }

export interface Call extends ExprBase {
  kind: 'Call';
  callee: Expr;
  args: Expr[];
  /** Set by the checker when the callee names a builtin function. */
  builtin?: string;
}

export interface Field extends ExprBase {
  kind: 'Field';
  object: Expr;
  name: string;
  nameSpan: Span;
  /** Field slot, set by the checker. */
  index?: number;
}

export interface Index extends ExprBase { kind: 'Index'; object: Expr; index: Expr }
export interface ArrayLit extends ExprBase { kind: 'Array'; elements: Expr[] }

export interface FieldInit { name: string; nameSpan: Span; value: Expr; index?: number }
export interface StructLit extends ExprBase {
  kind: 'StructLit';
  name: string;
  nameSpan: Span;
  fields: FieldInit[];
  info?: StructInfo;
}

export interface Param { name: string; nameSpan: Span; type: TypeExpr }

/** A function body: used both for `fn` declarations and anonymous `fn(...) {}` expressions. */
export interface Lambda extends ExprBase {
  kind: 'Lambda';
  name: string;
  nameSpan: Span | null;
  params: Param[];
  ret: TypeExpr | null;
  body: Block;
}

export type Expr =
  | IntLit | FloatLit | StringLit | BoolLit | Ident | Unary | Binary
  | Call | Field | Index | ArrayLit | StructLit | Lambda;

// ---------------------------------------------------------------- statements

export interface Block { kind: 'Block'; stmts: Stmt[]; span: Span }

export interface LetStmt {
  kind: 'Let';
  mutable: boolean;
  name: string;
  nameSpan: Span;
  annot: TypeExpr | null;
  init: Expr;
  span: Span;
}

export type AssignOp = '=' | '+=' | '-=' | '*=' | '/=' | '%=';
export interface AssignStmt { kind: 'Assign'; target: Expr; op: AssignOp; value: Expr; span: Span }
export interface ExprStmt { kind: 'ExprStmt'; expr: Expr; span: Span }
export interface IfStmt { kind: 'If'; cond: Expr; then: Block; else: Block | IfStmt | null; span: Span }
export interface WhileStmt { kind: 'While'; cond: Expr; body: Block; span: Span }

export interface ForRangeStmt {
  kind: 'ForRange';
  name: string;
  nameSpan: Span;
  start: Expr;
  end: Expr;
  inclusive: boolean;
  body: Block;
  span: Span;
}

export interface ForEachStmt { kind: 'ForEach'; name: string; nameSpan: Span; iterable: Expr; body: Block; span: Span }
export interface ReturnStmt { kind: 'Return'; value: Expr | null; span: Span }
export interface BreakStmt { kind: 'Break'; span: Span }
export interface ContinueStmt { kind: 'Continue'; span: Span }
export interface FnDecl { kind: 'FnDecl'; name: string; nameSpan: Span; lambda: Lambda; span: Span }

export interface StructDecl {
  kind: 'StructDecl';
  name: string;
  nameSpan: Span;
  fields: { name: string; nameSpan: Span; type: TypeExpr }[];
  span: Span;
}

export type Stmt =
  | Block | LetStmt | AssignStmt | ExprStmt | IfStmt | WhileStmt
  | ForRangeStmt | ForEachStmt | ReturnStmt | BreakStmt | ContinueStmt | FnDecl;

export type Item = FnDecl | StructDecl | LetStmt;

export interface Module { items: Item[] }
