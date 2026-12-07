/**
 * SLACK_* extension-typed-binding error codes.
 * Extension-emitted errors live in the extension's typed-binding namespace and
 * carry the SCREAMING_SNAKE slug prefix.
 *
 * Platform errors (`K9O_UNAUTHORIZED`, `K9O_FORBIDDEN`, `K9O_VALIDATION_ERROR`,
 * `K9O_CONFIG_VALUE_OUT_OF_BOUNDS`, `K9O_BFF_INTERNAL_ERROR`,
 * `K9O_WEBHOOK_SIGNATURE_INVALID`) are emitted by the substrate and are NOT
 * redeclared here.
 */

export const SLACK_ERROR_CODE = {
  /** Slack-side API rate-limit reached. Retry-After applies. HTTP 503. */
  API_RATE_LIMITED: "SLACK_API_RATE_LIMITED",

  /** Workspace has uninstalled the Slack app. HTTP 410. */
  APP_UNINSTALLED: "SLACK_APP_UNINSTALLED",
} as const;

export type SlackErrorCode =
  (typeof SLACK_ERROR_CODE)[keyof typeof SLACK_ERROR_CODE];

/** HTTP status mapping. */
export const SLACK_ERROR_HTTP_STATUS: Record<SlackErrorCode, number> = {
  SLACK_API_RATE_LIMITED: 503,
  SLACK_APP_UNINSTALLED: 410,
};

export class SlackExtensionError extends Error {
  readonly code: SlackErrorCode;
  readonly httpStatus: number;
  override readonly cause?: unknown;

  constructor(code: SlackErrorCode, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "SlackExtensionError";
    this.code = code;
    this.httpStatus = SLACK_ERROR_HTTP_STATUS[code];
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}
