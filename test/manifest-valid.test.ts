/**
 * The manifest against the signer's own validator. Point K9O_MANIFEST_VALIDATOR at the framework's `validate.ts` (the module
 * that exports `validateManifest`) to run the first test. Without it that test is skipped; the others always run.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { INGEST_ALLOW_PATTERN, CHANNEL_ID_PATTERN, SEND_CHANNEL_ID_PATTERN, EVENT_TYPES } from "../src/settings.ts";

const path = process.env["K9O_MANIFEST_VALIDATOR"];
const KEYS = ["send_channel_allowlist", "send_channel_blocklist", "outbound_api_rate_limit_per_minute", "enabled_event_types", "ingest_channel_allowlist", "ingest_channel_blocklist"] as const;
type Setting = { key: string; label: string; description: string; type: string; default?: unknown; protected?: boolean; sink?: string; item_pattern?: string; values?: string[]; min?: number; max?: number; sentinels?: number[]; max_items?: number };
const settings = ((manifest as { install_config?: unknown }).install_config ?? []) as Setting[];
const by = (k: string) => settings.find((c) => c.key === k);

describe("manifest validates", () => {
  (path === undefined || path === "" ? test.skip : test)("validateManifest accepts the manifest, and the emitted install_config keeps every setting protected", async () => {
    const v = (await import(path as string)) as { validateManifest: (m: unknown) => { ok: boolean; error?: unknown; value?: { requires?: unknown; install_config?: unknown } } };
    const r = v.validateManifest(manifest);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    const emitted = (r.value?.install_config ?? []) as Setting[];
    expect(emitted.map((c) => c.key).sort()).toEqual([...KEYS].sort());
    for (const k of KEYS) expect([k, emitted.find((c) => c.key === k)?.protected]).toEqual([k, true]);
  });

  test("the credential role: oauth for issuer slack, the one scope chat:write, one host, and the matching egress grant", () => {
    expect(manifest.requires).toEqual([{ role: "slack-bot", shape: "oauth2_authorization_code", credential_source: "install", issuer: "slack", destination_hosts: ["slack.com"], oauth: { provider: "slack", scopes: ["chat:write"] } }]);
    expect(manifest.permissions).toContainEqual({ domain: "egress", action: "authenticated_send", qualifier: ["slack-bot"] });
  });

  test("all six settings are protected, and there are no others", () => {
    for (const k of KEYS) expect([k, by(k)?.protected]).toEqual([k, true]);
    expect(settings.map((c) => c.key).sort()).toEqual([...KEYS].sort());
  });

  test("the channel lists: no sink, ids only, send defaults empty, ingest allow list defaults to *", () => {
    // A send target is a channel, private channel or existing DM channel (C, G, D); a user id (U, W) would open a DM the bot was never added to.
    for (const k of ["send_channel_allowlist", "send_channel_blocklist"]) {
      expect(by(k)).toMatchObject({ type: "list", default: [], item_pattern: SEND_CHANNEL_ID_PATTERN, max_items: 100 });
      expect(new RegExp(SEND_CHANNEL_ID_PATTERN).test("U0123456789")).toBe(false);
      expect(new RegExp(SEND_CHANNEL_ID_PATTERN).test("W0123456789")).toBe(false);
    }
    expect(by("ingest_channel_blocklist")).toMatchObject({ type: "list", default: [], item_pattern: CHANNEL_ID_PATTERN, max_items: 100 });
    expect(by("ingest_channel_allowlist")).toMatchObject({ type: "list", default: ["*"], item_pattern: INGEST_ALLOW_PATTERN });
    for (const c of settings) expect([c.key, c.sink]).toEqual([c.key, undefined]);
  });

  test("the send allow list says an empty list is every channel the bot is in, and not off", () => {
    const d = by("send_channel_allowlist")!.description;
    expect(d).toContain("Leave empty to allow every channel the Slack app has been added to");
    expect(d).toContain("does not turn sending off");
  });

  test("the ceiling and the event types", () => {
    expect(by("outbound_api_rate_limit_per_minute")).toMatchObject({ default: 100, min: 1, max: 100000, sentinels: [-1] });
    expect(by("enabled_event_types")?.default).toEqual([...EVENT_TYPES]);
    expect(by("enabled_event_types")?.values).toEqual([...EVENT_TYPES]);
  });

  test("the settings avoid the words the validator reserves for destinations and credentials", () => {
    const re = /\b(urls?|uris?|hosts?|hostnames?|domains?|endpoints?|origins?|secrets?|tokens?|passwords?|credentials?|bearer)\b/i;
    for (const c of settings) expect([c.key, re.test(`${c.key} ${c.label} ${c.description}`.replace(/_/g, " "))]).toEqual([c.key, false]);
  });

  test("feature_flags are gone and so is every setting no served path reads", () => {
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    const text = JSON.stringify(manifest);
    for (const k of ["transparency_anchor_emit_enabled", "custody_mode_mandatory", "interactive_components_enabled", "slash_commands_enabled", "block_kit_composer_iframe_enabled", "mc_outbound_api_threshold_enabled", "audit_per_message_event_enabled"]) expect(text).not.toContain(k);
  });

  test("the version is 1.3.4 in the manifest, package.json and openapi.yaml", async () => {
    expect(manifest.version).toBe("1.3.4");
    const { readFileSync } = await import("node:fs");
    expect(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version).toBe("1.3.4");
    expect(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8")).toContain('version: "1.3.4"');
  });

  test("the two counter tables are declared with no personal data", () => {
    expect(manifest.schema?.tables).toEqual(expect.arrayContaining(["slack_rate_counters", "slack_dropped_counts"]));
    const pd = (manifest as unknown as { personal_data?: Array<{ table: string; no_personal_data?: boolean }> }).personal_data ?? [];
    for (const t of ["slack_rate_counters", "slack_dropped_counts"]) expect(pd.find((e) => e.table === t)?.no_personal_data).toBe(true);
  });
});
