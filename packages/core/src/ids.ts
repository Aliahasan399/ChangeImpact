import { sep } from "node:path";

declare const brand: unique symbol;

export type Brand<T, B extends string> = T & {
  readonly [brand]: B;
};

export type FileId = Brand<string, "FileId">;
export type SymbolId = Brand<string, "SymbolId">;
export type EdgeId = Brand<string, "EdgeId">;

export function fileId(path: string): FileId {
  return `file:${path}` as FileId;
}

export function symbolId(
  filePath: string,
  qualifiedName: string,
  startOffset: number,
  kind: string,
): SymbolId {
  return `symbol:${filePath}#${encodeURIComponent(qualifiedName)}@${startOffset}:${kind}` as SymbolId;
}

export function dependencyEdgeId(
  fromId: string,
  toId: string,
  kind: string,
  spanStart: number | undefined,
): EdgeId {
  const span = spanStart === undefined ? "file" : String(spanStart);
  return `edge:${fromId}->${toId}:${kind}:${span}` as EdgeId;
}

export function toPosixPath(value: string): string {
  return sep === "\\" ? value.replaceAll("\\", "/") : value;
}
