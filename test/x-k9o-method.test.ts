/**
 * Every operation in openapi.yaml declares `x-k9o-method: "<group>.<verb>"`: the name of the SDK handle method for the
 * operation. Names match the grammar, are unique, and avoid the names that collide with object built-ins.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;
const FORBIDDEN = ["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"];

type Operation = { path: string; method: string; operationId: string; declared: string[] };

/** A minimal line-based reader: the operations under `paths:` and the `x-k9o-method` values inside each. */
function operations(): Operation[] {
  const lines = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8").split("\n");
  const ops: Operation[] = [];
  let inPaths = false;
  let path = "";
  let current: Operation | undefined;
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inPaths = line.startsWith("paths:");
      current = undefined;
      continue;
    }
    if (!inPaths) continue;
    const p = /^  (\/\S*):\s*$/.exec(line);
    if (p) {
      path = p[1] as string;
      current = undefined;
      continue;
    }
    const m = /^    ([a-z]+):\s*$/.exec(line);
    if (m && HTTP_METHODS.includes(m[1] as string)) {
      current = { path, method: m[1] as string, operationId: "", declared: [] };
      ops.push(current);
      continue;
    }
    if (!current) continue;
    const id = /^      operationId:\s*(\S+)/.exec(line);
    if (id) current.operationId = id[1] as string;
    const x = /^      x-k9o-method:\s*"?([^"\s]+)"?\s*$/.exec(line);
    if (x) current.declared.push(x[1] as string);
  }
  return ops;
}

describe("x-k9o-method", () => {
  const ops = operations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares exactly one x-k9o-method", () => {
    for (const o of ops) expect([`${o.method} ${o.path}`, o.declared.length]).toEqual([`${o.method} ${o.path}`, 1]);
  });

  test("every name matches <group>.<verb> and avoids the forbidden words", () => {
    for (const o of ops) {
      const name = o.declared[0] ?? "";
      expect([o.operationId, NAME.test(name)]).toEqual([o.operationId, true]);
      for (const part of name.split(".")) expect([o.operationId, FORBIDDEN.includes(part)]).toEqual([o.operationId, false]);
    }
  });

  test("no two operations share a name", () => {
    const names = ops.map((o) => o.declared[0]);
    expect(new Set(names).size).toBe(names.length);
  });
});
