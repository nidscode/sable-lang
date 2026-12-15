import type { Span } from './span.ts';

export interface StructField {
  name: string;
  ty: Type;
  span: Span;
}

export interface StructInfo {
  name: string;
  /** Position in the program's struct table; the VM uses it to find field names. */
  index: number;
  fields: StructField[];
  span: Span;
}

/**
 * Static types. `error` is the poison type: it is produced after a reported
 * error and is compatible with everything, so one mistake does not cascade.
 */
export type Type =
  | { k: 'int' }
  | { k: 'float' }
  | { k: 'bool' }
  | { k: 'string' }
  | { k: 'void' }
  | { k: 'error' }
  | { k: 'array'; elem: Type }
  | { k: 'fn'; params: Type[]; ret: Type }
  | { k: 'struct'; info: StructInfo };

export const INT: Type = { k: 'int' };
export const FLOAT: Type = { k: 'float' };
export const BOOL: Type = { k: 'bool' };
export const STRING: Type = { k: 'string' };
export const VOID: Type = { k: 'void' };
export const ERROR: Type = { k: 'error' };

export const arrayOf = (elem: Type): Type => ({ k: 'array', elem });
export const fnType = (params: Type[], ret: Type): Type => ({ k: 'fn', params, ret });

export function typeEq(a: Type, b: Type): boolean {
  if (a.k === 'error' || b.k === 'error') return true;
  switch (a.k) {
    case 'array':
      return b.k === 'array' && typeEq(a.elem, b.elem);
    case 'fn':
      return b.k === 'fn' &&
        a.params.length === b.params.length &&
        a.params.every((p, i) => typeEq(p, b.params[i])) &&
        typeEq(a.ret, b.ret);
    case 'struct':
      return b.k === 'struct' && a.info === b.info;
    default:
      return a.k === b.k;
  }
}

export function show(t: Type): string {
  switch (t.k) {
    case 'array':
      return `[${show(t.elem)}]`;
    case 'fn':
      return `fn(${t.params.map(show).join(', ')})${t.ret.k === 'void' ? '' : ` -> ${show(t.ret)}`}`;
    case 'struct':
      return t.info.name;
    case 'error':
      return '{unknown}';
    default:
      return t.k;
  }
}

export const isNumeric = (t: Type) => t.k === 'int' || t.k === 'float';
