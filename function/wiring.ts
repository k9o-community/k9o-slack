/**
 * k9o-slack: the production dependencies of the send path (src/chat-send.ts) and the ingest.
 *
 * The call to Slack goes through `k9o.credentials.send` on the `slack-bot` role: core adds the credential. The install's settings
 * are read per request from the install's own config route with the dispatch's plugin token (function/config-reader.ts); when
 * they cannot be read the call refuses. A request body never supplies one.
 */
import type { DispatchContext, ExtensionClient } from "@k9o/extension-runtime";
import { credentialsSender, type ChatDeps, type CredentialsClient, type RateTables } from "../src/chat-send.ts";
import type { SettingsReader } from "../src/settings.ts";
import { configSettingsReader, type FetchFn } from "./config-reader.ts";

export type SettingsFor = (ctx: DispatchContext) => SettingsReader;

export const defaultSettingsFor = (extensionSlug: string, fetchFn?: FetchFn): SettingsFor => (ctx) =>
  configSettingsReader(
    {
      baseUrl: ctx.client.baseUrl ?? "",
      projectSlug: ctx.client.projectSlug ?? "",
      extensionSlug: ctx.client.extensionSlug ?? extensionSlug,
      pluginToken: ctx.client.pluginToken ?? "",
    },
    fetchFn,
  );

export function sendDepsFor(client: ExtensionClient, ctx: DispatchContext, settingsFor: SettingsFor = defaultSettingsFor("slack")): ChatDeps {
  return {
    sender: credentialsSender((client as unknown as { credentials: CredentialsClient }).credentials),
    tables: client.tables as unknown as RateTables,
    settings: settingsFor(ctx),
  };
}
