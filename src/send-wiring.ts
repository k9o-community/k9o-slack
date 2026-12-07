/**
 * The platform wiring around `handleSend`: who may trigger a send.
 *
 * A send runs only for a frame whose DISPATCH CONTEXT says `messaging.send`. Core mints that context; a caller who invokes
 * the function directly (or through a tool token) cannot set it, so a forged `payload.kind` alone sends nothing and reads nothing.
 */

import { handleSend, type ChatDeps, type SendResult } from "./chat-send.ts";

/** The dispatch context's own `kind`, set by core when it dispatches a provider send. */
export function isPlatformSend(context: unknown): boolean {
  return context !== null && typeof context === "object" && (context as Record<string, unknown>)["kind"] === "messaging.send";
}

export type ServeDeps = {
  /** Built per dispatch from the frame's context (the plugin token is minted per call): the sender on the `slack-bot` role, the settings read and the tables. */
  depsFor: (context: unknown) => ChatDeps;
};

/** The function handler: a send only for a platform dispatch; anything else sends nothing. */
export async function serveSend(req: { payload: unknown; context?: unknown }, deps: ServeDeps): Promise<SendResult> {
  if (!isPlatformSend(req.context)) {
    return { result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "not_a_platform_dispatch" };
  }
  try {
    return await handleSend(req.payload, deps.depsFor(req.context));
  } catch {
    return { result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "send_error" };
  }
}
