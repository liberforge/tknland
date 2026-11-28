import { base64UrlToBytes, bytesToBase64Url, wipeBytes } from "@/lib/bytes";
import {
  isMockBiometrics,
  mockCredentialId,
  mockPrfOutput,
} from "@/lib/webauthn/mock-biometrics";

export { isMockBiometrics } from "@/lib/webauthn/mock-biometrics";

type PrfExtensionOutputs = {
  enabled?: boolean;
  results?: { first?: ArrayBuffer };
};

function getRpId(): string {
  const host = window.location.hostname;
  // IP hosts are rejected by platform authenticators ("invalid domain").
  // Use http://localhost:5173 for local WebAuthn, not 127.0.0.1.
  if (host === "127.0.0.1" || host === "[::1]" || host === "::1") {
    throw new Error(
      "Abre http://localhost:5173 (no 127.0.0.1): las claves de acceso necesitan un nombre de host.",
    );
  }
  return host;
}

export function getWebAuthnHostHint(): string | null {
  if (isMockBiometrics()) return null;
  const host = window.location.hostname;
  if (host === "127.0.0.1" || host === "[::1]" || host === "::1") {
    return "Abre http://localhost:5173 en lugar de 127.0.0.1: la biometría necesita un nombre de host.";
  }
  return null;
}

function webAuthnCreateHint(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "AbortError") {
    return "La clave de acceso se canceló o bloqueó. Abre esta URL en Chrome (no en un navegador integrado), desbloquea el teléfono con biometría o PIN y usa el Administrador de contraseñas de Google.";
  }
  if (name === "NotSupportedError" || name === "SecurityError") {
    return "Este navegador no puede crear aquí una clave de acceso. Hace falta biometría y HTTPS.";
  }
  if (err instanceof Error && err.message) return err.message;
  return "No se pudo crear la clave de acceso";
}

/**
 * Keep the browser exception. Some browsers omit `stack` on DOMException,
 * so those get a stack from this call and the original exception as `cause`.
 */
function rethrowWebAuthn(err: unknown): never {
  const hint = webAuthnCreateHint(err);
  if (err instanceof Error && err.message === hint && err.stack) throw err;
  const wrapped = new Error(hint, { cause: err instanceof Error ? err : undefined });
  if (err instanceof DOMException) {
    wrapped.name = err.name;
    (wrapped as { code?: number }).code = err.code;
  }
  throw wrapped;
}

let immediateGetSupported: boolean | null = null;

/** True after `isPrfSupported` when this browser can fail a passkey lookup with no UI. */
export function canImmediateGet(): boolean {
  return immediateGetSupported === true;
}

export async function isPrfSupported(): Promise<boolean> {
  if (isMockBiometrics()) return true;

  if (typeof window === "undefined" || !window.PublicKeyCredential) {
    return false;
  }

  try {
    const capsFn = (
      PublicKeyCredential as unknown as {
        getClientCapabilities?: () => Promise<Record<string, boolean>>;
      }
    ).getClientCapabilities;

    if (capsFn) {
      const caps = await capsFn.call(PublicKeyCredential);
      immediateGetSupported = caps.immediateGet === true;
      if (caps["extension:prf"] === true) return true;
      if (caps["extension:prf"] === false) return false;
    }
  } catch {
    // Fall through to platform check.
  }

  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export type PasskeyWithPrf = {
  credentialId: Uint8Array;
  prfOutput: Uint8Array;
  /** `PublicKeyCredential.toJSON()` from the create ceremony. */
  registration: Record<string, unknown>;
};

export type PrfAssertion = {
  credentialId: Uint8Array;
  prfOutput: Uint8Array;
  /** `PublicKeyCredential.toJSON()` from the get ceremony. */
  assertion: Record<string, unknown>;
};

export class WebAuthnCancelled extends Error {
  constructor() {
    super("Se canceló la confirmación biométrica.");
    this.name = "WebAuthnCancelled";
  }
}

function isWebAuthnCancel(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === "NotAllowedError" || err.name === "AbortError")
  );
}

function standaloneBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function passkeyAccountName(date = new Date()): string {
  return `tkn.land-${date.toISOString()}`;
}

function credentialJson(credential: PublicKeyCredential): Record<string, unknown> {
  const withJson = credential as PublicKeyCredential & {
    toJSON?: () => Record<string, unknown>;
  };
  if (typeof withJson.toJSON !== "function") {
    throw new Error("Este navegador no puede enviar la clave de acceso.");
  }
  return withJson.toJSON() as unknown as Record<string, unknown>;
}

/** How `Crear` builds `navigator.credentials.create`. */
export type PasskeyCreateStyle = "platform" | "webauthn" | "webauthn-prf";

async function createPlatformCredential(
  challenge: Uint8Array,
): Promise<PublicKeyCredential> {
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const accountName = passkeyAccountName();
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: standaloneBuffer(challenge),
    rp: { name: "tkn.land", id: getRpId() },
    user: {
      id: userId,
      name: accountName,
      displayName: accountName,
    },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ],
    authenticatorSelection: {
      authenticatorAttachment: "platform",
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
    timeout: 90_000,
    attestation: "none",
    // Enable PRF without evaluating it during create. The assert below
    // reads the bytes from this same phone.
    extensions: {
      prf: {},
    } as AuthenticationExtensionsClientInputs,
  };
  (
    publicKey as PublicKeyCredentialCreationOptions & { hints?: string[] }
  ).hints = ["client-device"];
  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new WebAuthnCancelled();
  }
  return credential;
}

/**
 * webauthn.io default Register, from `RegistrationService` plus the
 * `credProps` extension added in `registration_options`. Attachment "all"
 * leaves `authenticatorAttachment` unset. `requireResidentKey` stays false
 * unless `residentKey` is `"required"`.
 */
async function createWebAuthnCredential(
  challenge: Uint8Array,
  prf: boolean,
): Promise<PublicKeyCredential> {
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const accountName = passkeyAccountName();
  const extensions = {
    credProps: true,
    ...(prf ? { prf: {} } : {}),
  } as AuthenticationExtensionsClientInputs;
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: standaloneBuffer(challenge),
    rp: { name: "tkn.land", id: getRpId() },
    user: {
      id: userId,
      name: accountName,
      displayName: accountName,
    },
    pubKeyCredParams: [
      { type: "public-key", alg: -8 },
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ],
    timeout: 60_000,
    excludeCredentials: [],
    authenticatorSelection: {
      residentKey: "preferred",
      requireResidentKey: false,
      userVerification: "preferred",
    },
    attestation: "none",
    extensions,
  };
  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new WebAuthnCancelled();
  }
  return credential;
}

export async function createPasskeyWithPrf(
  prfSalt: Uint8Array,
  challenge: Uint8Array,
  style: PasskeyCreateStyle = "platform",
): Promise<PasskeyWithPrf> {
  if (isMockBiometrics()) {
    return {
      credentialId: mockCredentialId(),
      prfOutput: await mockPrfOutput(prfSalt),
      registration: { mock: true },
    };
  }

  let credential: PublicKeyCredential;
  try {
    credential =
      style === "platform"
        ? await createPlatformCredential(challenge)
        : await createWebAuthnCredential(challenge, style === "webauthn-prf");
  } catch (err) {
    if (err instanceof WebAuthnCancelled || isWebAuthnCancel(err)) {
      throw new WebAuthnCancelled();
    }
    rethrowWebAuthn(err);
  }

  const ext = credential.getClientExtensionResults() as {
    prf?: PrfExtensionOutputs;
  };
  if (ext.prf?.enabled === false) {
    throw new Error("Este dispositivo no admite claves de acceso con PRF");
  }

  const credentialId = new Uint8Array(credential.rawId);
  const registration = credentialJson(credential);
  const fromCreate = ext.prf?.results?.first;
  if (fromCreate) {
    return {
      credentialId,
      prfOutput: new Uint8Array(fromCreate),
      registration,
    };
  }

  // Android / some browsers only return PRF output on assert, not create.
  const asserted = await assertPasskeyWithPrf({ credentialId, prfSalt });
  return {
    credentialId,
    prfOutput: asserted.prfOutput,
    registration,
  };
}

function prfResultsFirst(credential: PublicKeyCredential): ArrayBuffer | undefined {
  const ext = credential.getClientExtensionResults() as {
    prf?: PrfExtensionOutputs;
  };
  return ext.prf?.results?.first;
}

function isCredentialManagerError(err: unknown): boolean {
  return err instanceof Error && /credential manager/i.test(err.message);
}

/**
 * A follow-up sheet was cancelled. This is not `WebAuthnCancelled`: that
 * signal means "this device has no passkey" when it arrives quickly, and
 * would create a second wallet.
 */
function cancelledFollowUp(err: unknown): Error {
  if (err instanceof WebAuthnCancelled) {
    return new Error("Se canceló la confirmación biométrica.");
  }
  return err instanceof Error ? err : new Error("No se pudo abrir la billetera");
}

type PasskeyGetOptions = {
  credentialId?: Uint8Array;
  prfSalt?: Uint8Array;
  challenge?: Uint8Array;
  /** Fail at once, with no sheet, when this device has no passkey. */
  immediate?: boolean;
  /** Android Credential Manager can reject `hints` together with PRF. */
  hints?: boolean;
  /** Ask for PRF only via `evalByCredential`. */
  prfByCredential?: boolean;
};

async function getPlatformAssertion(
  opts: PasskeyGetOptions,
): Promise<PublicKeyCredential> {
  const challenge = opts.challenge ?? crypto.getRandomValues(new Uint8Array(32));
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: standaloneBuffer(challenge),
    rpId: getRpId(),
    userVerification: "required",
    timeout: 90_000,
  };
  if (opts.prfSalt) {
    const byCredential =
      opts.prfByCredential === true && opts.credentialId
        ? {
            [bytesToBase64Url(opts.credentialId)]: { first: opts.prfSalt },
          }
        : undefined;
    publicKey.extensions = {
      prf: byCredential
        ? { evalByCredential: byCredential }
        : {
            eval: { first: opts.prfSalt },
            ...(opts.credentialId
              ? {
                  evalByCredential: {
                    [bytesToBase64Url(opts.credentialId)]: { first: opts.prfSalt },
                  },
                }
              : {}),
          },
    } as AuthenticationExtensionsClientInputs;
  }
  if (opts.credentialId) {
    publicKey.allowCredentials = [
      {
        type: "public-key",
        id: standaloneBuffer(opts.credentialId),
        transports: ["internal"],
      },
    ];
  } else if (opts.hints !== false) {
    (
      publicKey as PublicKeyCredentialRequestOptions & { hints?: string[] }
    ).hints = ["client-device"];
  }

  const request: CredentialRequestOptions = { publicKey };
  if (opts.immediate && !opts.credentialId) {
    (request as CredentialRequestOptions & { uiMode?: string }).uiMode =
      "immediate";
  }

  let assertion: PublicKeyCredential | null;
  try {
    assertion = (await navigator.credentials.get(request)) as PublicKeyCredential | null;
  } catch (err) {
    if (isWebAuthnCancel(err)) throw new WebAuthnCancelled();
    throw err;
  }
  if (!assertion) throw new WebAuthnCancelled();
  return assertion;
}

function assertionFromPrf(
  assertion: PublicKeyCredential,
  prfFirst: ArrayBuffer,
): PrfAssertion {
  return {
    credentialId: new Uint8Array(assertion.rawId),
    prfOutput: new Uint8Array(prfFirst),
    assertion: credentialJson(assertion),
  };
}

/**
 * Android often returns a discoverable passkey with no PRF output, or rejects
 * that get inside Credential Manager. The id from a get without PRF lets the
 * next get send `evalByCredential`, which is the request that returns the output.
 */
async function assertDiscoveredPasskey(prfSalt: Uint8Array): Promise<PrfAssertion> {
  let discovered: PublicKeyCredential;
  try {
    discovered = await getPlatformAssertion({ hints: false });
  } catch (err) {
    throw cancelledFollowUp(err);
  }
  if (discovered.rawId.byteLength === 0) {
    throw new Error("Falta el resultado PRF de la clave de acceso");
  }
  return assertWithCredentialId(prfSalt, new Uint8Array(discovered.rawId));
}

async function assertWithCredentialId(
  prfSalt: Uint8Array,
  credentialId: Uint8Array,
): Promise<PrfAssertion> {
  try {
    return await assertPasskeyWithPrf({ credentialId, prfSalt });
  } catch (err) {
    throw cancelledFollowUp(err);
  } finally {
    wipeBytes(credentialId);
  }
}

export async function assertPasskeyWithPrf(opts: {
  credentialId?: Uint8Array;
  prfSalt: Uint8Array;
  challenge?: Uint8Array;
  /** Fail at once, with no sheet, when this device has no passkey. */
  immediate?: boolean;
  hints?: boolean;
  prfByCredential?: boolean;
}): Promise<PrfAssertion> {
  if (isMockBiometrics()) {
    return {
      credentialId: opts.credentialId ?? mockCredentialId(),
      prfOutput: await mockPrfOutput(opts.prfSalt),
      assertion: { mock: true },
    };
  }

  let assertion: PublicKeyCredential;
  try {
    assertion = await getPlatformAssertion(opts);
  } catch (err) {
    if (err instanceof WebAuthnCancelled) throw err;
    if (!isCredentialManagerError(err)) throw err;
    // The silent lookup sends hints and PRF together. Android often rejects
    // that shape, then accepts a visible request or one without hints.
    if (!opts.credentialId && (opts.immediate || opts.hints !== false)) {
      return assertPasskeyWithPrf({
        prfSalt: opts.prfSalt,
        challenge: opts.challenge,
        hints: false,
      });
    }
    if (!opts.credentialId) return assertDiscoveredPasskey(opts.prfSalt);
    if (!opts.prfByCredential) {
      return assertPasskeyWithPrf({
        credentialId: opts.credentialId,
        prfSalt: opts.prfSalt,
        challenge: opts.challenge,
        prfByCredential: true,
      });
    }
    rethrowWebAuthn(err);
  }

  const prfFirst = prfResultsFirst(assertion);
  if (prfFirst) return assertionFromPrf(assertion, prfFirst);

  // Discoverable get: Android can authenticate and still omit PRF results.
  if (!opts.credentialId && assertion.rawId.byteLength > 0) {
    return assertWithCredentialId(opts.prfSalt, new Uint8Array(assertion.rawId));
  }

  throw new Error("Falta el resultado PRF de la clave de acceso");
}

export function parseCredentialId(stored: string): Uint8Array {
  return base64UrlToBytes(stored);
}

export function formatCredentialId(id: Uint8Array): string {
  return bytesToBase64Url(id);
}

export function wipePrfOutput(prf: Uint8Array): void {
  wipeBytes(prf);
}
