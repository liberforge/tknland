export type ClientErrorCause = {
  name: string;
  message: string;
  stack?: string;
  code?: number;
};

export type ClientErrorRecord = {
  code: string;
  step: string;
  name: string;
  message: string;
  method?: string;
  path?: string;
  online: boolean;
  /** Short git commit shown next to the error. */
  version?: string;
  stack?: string;
  /** DOMException legacy code, when the browser set one. */
  domCode?: number;
  causes?: ClientErrorCause[];
  /** Browser user agent, so a phone failure can be matched to its Chrome build. */
  ua?: string;
};

const STEP = /^[a-z0-9._-]{1,64}$/;
const CODE = /^[a-z0-9]{6}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const METHOD = /^(GET|POST|PUT|DELETE)$/;
const PATH = /^\/[A-Za-z0-9/_\-.]{0,120}$/;
const VERSION = /^[A-Za-z0-9._-]{1,16}$/;
const STACK_LIMIT = 4000;
const CAUSE_LIMIT = 4;

function scrub(text: string): string {
  return text
    .replace(/bearer\s+\S+/gi, "bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]")
    .replace(
      /\b(secret|mnemonic|seed|api[_-]?key|access[_-]?token|authorization)\b\s*[:=]\s*\S+/gi,
      "$1 [redacted]",
    )
    .replace(/\b[a-fA-F0-9]{64,}\b/g, "[redacted]")
    .replace(/https?:\/\/\S+/gi, redactUrl);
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

function redact(text: string): string {
  return scrub(text).replace(/\s+/g, " ").trim().slice(0, 240);
}

function redactBlock(text: string): string {
  return text
    .split("\n")
    .map((line) => scrub(line).replace(/[^\S\n]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, STACK_LIMIT);
}

function acceptCause(value: unknown): ClientErrorCause | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.message !== "string") return undefined;
  const message = redact(raw.message);
  if (!message) return undefined;
  const name =
    typeof raw.name === "string" && NAME.test(raw.name) ? raw.name : "Error";
  const stack =
    typeof raw.stack === "string" && raw.stack.trim()
      ? redactBlock(raw.stack)
      : undefined;
  const code =
    typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : undefined;
  return {
    name,
    message,
    ...(stack ? { stack } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

/** Accept only the fixed fields. Anything else is dropped and never logged. */
export function acceptClientError(
  body: unknown,
): { ok: true; record: ClientErrorRecord } | { ok: false } {
  if (!body || typeof body !== "object") return { ok: false };
  const raw = body as Record<string, unknown>;
  if (typeof raw.code !== "string" || !CODE.test(raw.code)) return { ok: false };
  if (typeof raw.step !== "string" || !STEP.test(raw.step)) return { ok: false };
  if (typeof raw.message !== "string") return { ok: false };
  const message = redact(raw.message);
  if (!message) return { ok: false };
  if (typeof raw.online !== "boolean") return { ok: false };

  const name =
    typeof raw.name === "string" && NAME.test(raw.name) ? raw.name : "Error";
  const method =
    typeof raw.method === "string" && METHOD.test(raw.method)
      ? raw.method
      : undefined;
  const path =
    typeof raw.path === "string" && PATH.test(raw.path) ? raw.path : undefined;
  const version =
    typeof raw.version === "string" && VERSION.test(raw.version)
      ? raw.version
      : undefined;
  const stack =
    typeof raw.stack === "string" && raw.stack.trim()
      ? redactBlock(raw.stack)
      : undefined;
  const domCode =
    typeof raw.domCode === "number" && Number.isFinite(raw.domCode)
      ? raw.domCode
      : undefined;
  const causes = Array.isArray(raw.causes)
    ? raw.causes
        .slice(0, CAUSE_LIMIT)
        .map(acceptCause)
        .filter((cause): cause is ClientErrorCause => cause !== undefined)
    : undefined;
  const ua =
    typeof raw.ua === "string" && raw.ua.trim() ? redact(raw.ua) : undefined;

  return {
    ok: true,
    record: {
      code: raw.code,
      step: raw.step,
      name,
      message,
      method,
      path,
      online: raw.online,
      version,
      stack,
      domCode,
      causes: causes && causes.length > 0 ? causes : undefined,
      ua,
    },
  };
}

export function logClientError(record: ClientErrorRecord): void {
  console.error(
    JSON.stringify({
      source: "client-error",
      at: new Date().toISOString(),
      code: record.code,
      step: record.step,
      name: record.name,
      message: record.message,
      method: record.method ?? null,
      path: record.path ?? null,
      online: record.online,
      version: record.version ?? null,
      stack: record.stack ?? null,
      domCode: record.domCode ?? null,
      causes: record.causes ?? null,
      ua: record.ua ?? null,
    }),
  );
}
