/** A failed request. The path has no query and no body. */
export class RequestError extends Error {
  readonly method: string;
  readonly path: string;

  constructor(method: string, path: string, message: string) {
    super(message);
    this.name = "RequestError";
    this.method = method;
    this.path = path;
  }
}

const CODE_ALPHABET = "abcdefghijkmnopqrstuvwxyz23456789";

function newCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return code;
}

/** Keep the file path and the stack's line:column. Drop the host and query. */
function redactUrl(url: string): string {
  const suffix = url.endsWith(")") ? ")" : "";
  const bare = suffix ? url.slice(0, -1) : url;
  const loc = bare.match(/:(\d+):(\d+)$/);
  const base = loc?.index !== undefined ? bare.slice(0, loc.index) : bare;
  try {
    const path = new URL(base).pathname || "/";
    return `${path}${loc ? `:${loc[1]}:${loc[2]}` : ""}${suffix}`;
  } catch {
    return `/${suffix}`;
  }
}

/** Drop tokens, keys, and query strings before a message is stored or shown. */
export function redactErrorText(text: string): string {
  const cleaned = text
    .replace(/bearer\s+\S+/gi, "bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]")
    .replace(
      /\b(secret|mnemonic|seed|api[_-]?key|access[_-]?token|authorization)\b\s*[:=]\s*\S+/gi,
      "$1 [redacted]",
    )
    .replace(/\b[a-fA-F0-9]{64,}\b/g, "[redacted]")
    .replace(/https?:\/\/[^\s]+/gi, redactUrl)
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 240);
}

function errorUrl(): string {
  if (typeof window !== "undefined" && window.location.hostname === "tkn.land") {
    return "https://www.tkn.land/api/client-error";
  }
  return "/api/client-error";
}

function appCommit(): string {
  return typeof __APP_COMMIT__ === "string" && __APP_COMMIT__ ? __APP_COMMIT__ : "unknown";
}

const STACK_LIMIT = 4000;
const CAUSE_LIMIT = 4;

type ReportedCause = {
  name: string;
  message: string;
  stack?: string;
  code?: number;
};

function errorCode(error: Error): number | undefined {
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function redactStack(stack: string): string {
  const lines = stack
    .split("\n")
    .map((line) => redactErrorText(line))
    .filter(Boolean);
  return lines.join("\n").slice(0, STACK_LIMIT);
}

function reportedCause(error: Error): ReportedCause {
  const stack = error.stack ? redactStack(error.stack) : undefined;
  const code = errorCode(error);
  return {
    name: error.name || "Error",
    message: redactErrorText(error.message) || "Error",
    ...(stack ? { stack } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

function causeChain(error: unknown): ReportedCause[] {
  const causes: ReportedCause[] = [];
  const seen = new Set<unknown>();
  let current = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  while (current instanceof Error && causes.length < CAUSE_LIMIT && !seen.has(current)) {
    seen.add(current);
    causes.push(reportedCause(current));
    current = (current as { cause?: unknown }).cause;
  }
  return causes;
}

function recordClientError(step: string, error: unknown): { message: string; code: string; version: string } {
  const name = error instanceof Error && error.name ? error.name : "Error";
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Error";
  const message = redactErrorText(raw) || "Error";
  const method = error instanceof RequestError ? error.method : undefined;
  const path = error instanceof RequestError ? error.path : undefined;
  const stack = error instanceof Error && error.stack ? redactStack(error.stack) : undefined;
  const domCode = error instanceof Error ? errorCode(error) : undefined;
  const causes = causeChain(error);
  const ua =
    typeof navigator !== "undefined" && navigator.userAgent
      ? redactErrorText(navigator.userAgent)
      : undefined;
  const code = newCode();
  const version = appCommit();
  const online = typeof navigator !== "undefined" ? navigator.onLine : true;

  void fetch(errorUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    body: JSON.stringify({
      code,
      step,
      name,
      message,
      method,
      path,
      online,
      version,
      stack,
      domCode,
      causes: causes.length > 0 ? causes : undefined,
      ua,
    }),
  }).catch(() => {
    // A failed report must not replace the error the person is already seeing.
  });

  return { message, code, version };
}

/**
 * Store a failure that the screen is retrying. The visible text stays as it
 * is; the log is the record that this attempt failed.
 */
export function reportClientError(step: string, error: unknown): void {
  recordClientError(step, error);
}

/**
 * Record a user-visible error and return the message with its short code.
 * The screen keeps the short message. The report also sends the error name,
 * stack, numeric code, and cause chain so the server log can be debugged.
 */
export function clientError(step: string, error: unknown): string {
  const { message, code, version } = recordClientError(step, error);
  return `${message} · ${code} · ${version}`;
}
