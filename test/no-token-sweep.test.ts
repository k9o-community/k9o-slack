/**
 * The extension holds no credential: nothing under src/ may call the platform's key service (`kibo.`) or carry an
 * `Authorization` header. The platform adds the Slack credential to each request (`credentials.send`). function/config-reader.ts
 * carries the platform's own per-dispatch token to the platform's config route, not a Slack credential.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

function sources(dir: URL): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) out.push(...sources(u));
    else if (/\.(tsx?|json)$/.test(e.name)) out.push(u.pathname);
  }
  return out;
}

describe("no token code in src/ or function/", () => {
  const files = sources(new URL("../src/", import.meta.url));
  const fnFiles = sources(new URL("../function/", import.meta.url));

  test("the sweep reads files", () => {
    expect(files.length).toBeGreaterThan(5);
    expect(fnFiles.length).toBeGreaterThan(2);
  });

  test("no file in src/ contains `kibo.` or an Authorization header", () => {
    for (const f of files) {
      const t = readFileSync(f, "utf8");
      expect([f, /kibo\./i.test(t)]).toEqual([f, false]);
      expect([f, /authorization/i.test(t)]).toEqual([f, false]);
    }
  });

  test("function/ carries no Slack credential: the only Authorization header is the config read's", () => {
    for (const f of fnFiles) {
      const text = readFileSync(f, "utf8");
      expect([f, /kibo\./i.test(text)]).toEqual([f, false]);
      const n = (text.match(/authorization\s*:/gi) ?? []).length;
      expect([f, n]).toEqual([f, f.endsWith("/function/config-reader.ts") ? 1 : 0]);
    }
    const reader = readFileSync(new URL("../function/config-reader.ts", import.meta.url), "utf8");
    expect(reader).toContain("/extensions/${encodeURIComponent(client.extensionSlug)}/config`");
    expect((reader.match(/fetchFn\(/g) ?? []).length).toBe(1);
  });

  test("no file keeps a token cipher or an OAuth exchange", () => {
    for (const f of [...files, ...fnFiles]) {
      const text = readFileSync(f, "utf8");
      for (const w of ["TokenCipher", "tokenCipher", "botAccessCt", "userAccessCt", "refreshCt", "accessCt", "client_secret", "exchangeCode", "refreshTokens", "oauth.v2.access", "getToken", "decrypt("]) expect([f, w, text.includes(w)]).toEqual([f, w, false]);
    }
  });

  test("the retired token modules are gone", () => {
    for (const n of ["main.ts", "oauth.ts"]) expect(existsSync(new URL(`../src/${n}`, import.meta.url))).toBe(false);
  });

  test("the manifest has no token setting and no feature_flags", () => {
    expect(JSON.stringify((manifest as { install_config?: unknown }).install_config)).not.toMatch(/api_key|apikey|secret|token/i);
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
  });

  test("the sweep catches what it names", () => {
    expect(/kibo\./i.test("await k9o.kibo.decrypt(x)")).toBe(true);
    expect(/authorization/i.test("{ Authorization: `Bearer ${t}` }")).toBe(true);
  });
});
