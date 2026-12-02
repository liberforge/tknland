import { clientError } from "@/lib/client-error";
import { clearMettalTokenCache } from "@/lib/mettal/client";
import { disconnectMettal } from "@/lib/mettal/credentials";
import { useEffect, useState, type ReactNode } from "react";
import type { Address } from "viem";
import { ActivityPanel } from "./ActivityPanel";
import { BackupFlow } from "./BackupFlow";
import { HighlightedAddress } from "./DestinationAccount";
import { getPublicClient } from "@/lib/evm/client";
import { estimateNetworkCredit } from "@/lib/evm/gas-virality";
import { getPenmtBalance } from "@/lib/evm/penmt";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  normalizeMnemonic,
  replaceDeviceVaultMnemonic,
  withDeviceVaultSeed,
} from "@/lib/vault/ceremony";
import {
  ensurePrimaryEvmAccount,
  getPrimaryAddress,
} from "@/lib/vault/evm";
import type { DeviceVaultRecord } from "@/lib/vault/types";
import {
  getSimulatedAddress,
  setSimulatedAddress,
  useSimulatedAddress,
} from "@/lib/evm/dev-address";

/** Drop `cut` characters from the center and mark the gap. */
function shortenMiddle(value: string, cut: number): string {
  if (cut <= 0 || value.length <= cut) return value;
  const keep = value.length - cut;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${value.slice(0, head)}...${value.slice(value.length - tail)}`;
}

type MenuSheetProps = {
  open: boolean;
  /** View shown when the sheet opens. */
  initialView?: MenuView;
  onClose: () => void;
  onClearIndexedDb?: () => void;
  clearError?: string | null;
  backupCompleted?: boolean;
  mockBiometrics?: boolean;
  vault: DeviceVaultRecord;
  onVaultUpdated?: (vault: DeviceVaultRecord) => void;
  onRevealSeed: () => Promise<string>;
  onBackupCompleted?: () => Promise<void>;
  onConnectMettal?: () => void;
};

type MenuView =
  | "menu"
  | "about"
  | "advanced"
  | "disconnect"
  | "backup"
  | "network"
  | "restore"
  | "simulate"
  | "activity";

type NetworkStatus =
  | { kind: "idle" }
  | { kind: "unlocking" }
  | { kind: "loading" }
  | {
      kind: "ready";
      penmtFormatted: string;
      approxSends: number;
      needsPackSoon: boolean;
    }
  | { kind: "error"; message: string };

export function MenuSheet({
  open,
  initialView = "menu",
  onClose,
  onClearIndexedDb,
  clearError,
  backupCompleted = false,
  mockBiometrics = false,
  vault,
  onVaultUpdated,
  onRevealSeed,
  onBackupCompleted,
  onConnectMettal,
}: MenuSheetProps) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const [view, setView] = useState<MenuView>("menu");
  const [network, setNetwork] = useState<NetworkStatus>({ kind: "idle" });
  const [resolvedAddress, setResolvedAddress] = useState<Address | null>(
    () => getPrimaryAddress(vault),
  );

  const [copiedAccount, setCopiedAccount] = useState(false);
  const [restorePhrase, setRestorePhrase] = useState("");
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const simulatedAddress = useSimulatedAddress();
  const [simulateInput, setSimulateInput] = useState("");
  const [simulateError, setSimulateError] = useState<string | null>(null);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const [disconnected, setDisconnected] = useState(false);

  useEffect(() => {
    let frame = 0;
    let secondFrame = 0;
    let timer = 0;

    if (open) {
      setMounted(true);
      setView(initialView);
      setNetwork({ kind: "idle" });
      setResolvedAddress(getPrimaryAddress(vault));
      setCopiedAccount(false);
      setRestorePhrase("");
      setRestoreError(null);
      setRestoreBusy(false);
      setDisconnectError(null);
      setDisconnectBusy(false);
      setDisconnected(false);
      // Wait until the hidden panel has been painted before transitioning it in.
      frame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => setVisible(true));
      });
    } else {
      setVisible(false);
      timer = window.setTimeout(() => setMounted(false), 250);
    }

    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(secondFrame);
      clearTimeout(timer);
    };
    // Only re-run when the sheet opens — vault updates must not reset it.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- vault read only when opening
  }, [open, initialView]);

  useEffect(() => {
    if (!open || view !== "network") return;

    let cancelled = false;
    setNetwork({ kind: "loading" });

    void (async () => {
      try {
        let address =
          getSimulatedAddress() ??
          resolvedAddress ??
          getPrimaryAddress(vault);

        if (!address) {
          setNetwork({ kind: "unlocking" });
          const resolved = await withDeviceVaultSeed(vault, async (mnemonic) => {
            const { vault: updated, account } = await ensurePrimaryEvmAccount(
              vault,
              mnemonic,
            );
            onVaultUpdated?.(updated);
            return account.address as Address;
          });
          if (cancelled) return;
          address = resolved;
          setResolvedAddress(address);
        }

        setNetwork({ kind: "loading" });
        const ethWei = await getPublicClient().getBalance({ address });
        if (cancelled) return;
        setNetwork({ kind: "ready", ...estimateNetworkCredit(ethWei) });
      } catch (err) {
        if (cancelled) return;
        setNetwork({
          kind: "error",
          message: clientError(
            "menu.network",
            err instanceof Error ? err : "No se pudo consultar el saldo de red.",
          ),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
    // onVaultUpdated is intentionally omitted (inline from parent).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, view, vault, resolvedAddress, simulatedAddress]);

  if (!mounted) return null;

  const displayAddress =
    simulatedAddress ?? resolvedAddress ?? getPrimaryAddress(vault);

  async function handleRevealAccount() {
    let address = displayAddress;
    if (!address) {
      try {
        address = await withDeviceVaultSeed(vault, async (mnemonic) => {
          const { vault: updated, account } = await ensurePrimaryEvmAccount(
            vault,
            mnemonic,
          );
          onVaultUpdated?.(updated);
          return account.address as Address;
        });
        setResolvedAddress(address);
      } catch {
        return;
      }
    }
    try {
      await navigator.clipboard.writeText(address);
      setCopiedAccount(true);
      window.setTimeout(() => setCopiedAccount(false), 1500);
    } catch {
      // Clipboard may be unavailable; address is still visible in the menu.
    }
  }

  async function handleRestoreSeed() {
    const mnemonic = normalizeMnemonic(restorePhrase);
    if (!mnemonic) {
      setRestoreError("Escribe las 12 palabras, en orden.");
      return;
    }
    if (!validateMnemonic(mnemonic, wordlist)) {
      setRestoreError(
        "La frase secreta no es válida. Revisa las palabras y el orden.",
      );
      return;
    }

    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const address = getSimulatedAddress() ?? getPrimaryAddress(vault);
      const balance = address
        ? (await getPenmtBalance(address)).formatted
        : "0.00";
      if (Number(balance) !== 0) {
        setRestoreError(
          "Esta billetera tiene saldo. Restaurar reemplazaría esos fondos.",
        );
        return;
      }
      const updated = await replaceDeviceVaultMnemonic(vault, restorePhrase);
      setRestorePhrase("");
      setResolvedAddress(getPrimaryAddress(updated));
      onVaultUpdated?.(updated);
      onClose();
    } catch (err) {
      setRestoreError(
        clientError(
          "menu.restore",
          err instanceof Error ? err : "No se pudo restaurar la frase.",
        ),
      );
    } finally {
      setRestoreBusy(false);
    }
  }

  const mettalLinked =
    vault.mettalConnected === true || Boolean(vault.mettalCredentials);

  async function handleDisconnectMettal() {
    if (disconnectBusy || !mettalLinked) return;
    setDisconnectError(null);
    setDisconnectBusy(true);
    try {
      const updated = await disconnectMettal(vault);
      clearMettalTokenCache();
      onVaultUpdated?.(updated);
      setDisconnected(true);
    } catch (err) {
      setDisconnectError(
        clientError(
          "menu.mettal.disconnect",
          err instanceof Error ? err : "No se pudo desconectar Mettal.",
        ),
      );
    } finally {
      setDisconnectBusy(false);
    }
  }

  const title =
    view === "about"
      ? "Acerca de"
      : view === "advanced"
        ? "Opciones Avanzadas"
        : view === "disconnect"
          ? "Desconectar Mettal"
          : view === "backup"
        ? "Copia de seguridad"
        : view === "network"
          ? "Recarga de Red"
          : view === "restore"
            ? "Restaurar frase"
            : view === "simulate"
              ? "Simular dirección"
              : view === "activity"
                ? "Historial"
                : "Menú";

  const networkStatusMessage =
    network.kind === "unlocking"
      ? mockBiometrics
        ? "Desbloqueando billetera…"
        : "Confirma tu biometría para ver el saldo…"
      : network.kind === "loading" || network.kind === "idle"
        ? "Consultando saldo…"
        : null;

  return (
    <div className="fixed inset-0 z-50 flex justify-center">
      <button
        type="button"
        aria-label="Cerrar menú"
        className={`absolute inset-0 bg-black/55 transition-opacity duration-[250ms] motion-reduce:transition-none ${
          visible ? "opacity-100" : "opacity-0"
        }`}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`relative z-10 flex min-h-dvh w-full min-w-0 max-w-md flex-col overflow-x-hidden overflow-y-auto border border-line bg-surface-raised px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))] transition-transform duration-[250ms] ease-out motion-reduce:transform-none motion-reduce:transition-none ${
          visible ? "translate-y-0" : "translate-y-full"
        }`}
      >
        {view !== "menu" ? (
          <button
            type="button"
            aria-label={view === "advanced" ? "Volver" : "Cerrar"}
            onClick={view === "advanced" ? () => setView("menu") : onClose}
            className="absolute right-2 top-[max(0.15rem,env(safe-area-inset-top))] z-20 flex h-18 w-18 items-center justify-center text-ink"
          >
            <span className="text-[2rem] leading-none">×</span>
          </button>
        ) : null}
        {view === "menu" ? (
          <>
            <div className="flex items-center justify-between">
              <p className="pl-9 text-xl font-semibold text-ink">Menú</p>
              <button
                type="button"
                aria-label="Cerrar"
                onClick={onClose}
                className="flex h-9 w-18 shrink-0 items-center justify-center text-ink"
              >
                <span className="text-[2rem] leading-none">×</span>
              </button>
            </div>
            <ul className="mt-4 divide-y divide-line">
              <MenuItem
                icon="account"
                label="Tu cuenta TKN"
                hint={
                  displayAddress ? (
                    <span className="break-all font-mono text-xs">
                      <HighlightedAddress address={shortenMiddle(displayAddress, 10)} />
                      {copiedAccount ? (
                        <span className="mt-1 block text-accent">
                          Copiado al portapapeles
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    "Toca para revelar y copiar"
                  )
                }
                onClick={() => void handleRevealAccount()}
              />
              <MenuItem
                icon="clock"
                label="Historial"
                hint="Depósitos, retiros y envíos"
                onClick={() => setView("activity")}
              />
              <MenuItem
                icon="safe"
                label="Haz una Copia de Seguridad"
                hint={
                  backupCompleted
                    ? "Ver frase secreta"
                    : "Respalda tu frase secreta"
                }
                onClick={() => setView("backup")}
              />
              <MenuItem
                icon="safe"
                label="Restaurar con frase secreta"
                hint="Accede a tu saldo con tu frase secreta."
                onClick={() => {
                  setRestoreError(null);
                  setView("restore");
                }}
              />
              <MenuItem
                icon="gas"
                label="Recarga de Red"
                hint="Saldo de red y envíos"
                onClick={() => setView("network")}
              />
              <MenuItem
                icon="options"
                label="Opciones Avanzadas"
                hint="Mettal y otros ajustes"
                onClick={() => {
                  setDisconnectError(null);
                  setView("advanced");
                }}
              />
              <MenuItem
                icon="info"
                label="Acerca de"
                hint="Billetera tkn.land"
                onClick={() => setView("about")}
              />
              {import.meta.env.DEV ? (
                <MenuItem
                  label="DEV: replace seed phrase"
                  hint="Reemplaza la frase aunque haya saldo"
                  onClick={() => {
                    setRestoreError(null);
                    setView("restore");
                  }}
                />
              ) : null}
              {import.meta.env.DEV ? (
                <MenuItem
                  label="DEV: Simular dirección"
                  hint={
                    simulatedAddress
                      ? `Leyendo ${simulatedAddress.slice(0, 6)}…${simulatedAddress.slice(-4)}. No firma.`
                      : "Lee saldos y el envío de otra cuenta"
                  }
                  onClick={() => {
                    setSimulateInput(getSimulatedAddress() ?? "");
                    setSimulateError(null);
                    setView("simulate");
                  }}
                />
              ) : null}
              {onClearIndexedDb ? (
                <MenuItem
                  label="DEV: Clear IndexedDB"
                  hint={
                    clearError ??
                    "Borra los datos del sitio, como Safari tras dos semanas"
                  }
                  onClick={onClearIndexedDb}
                />
              ) : null}
            </ul>
            <button
              type="button"
              onClick={onClose}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
            >
              Cerrar
            </button>
          </>
        ) : null}
        {view === "advanced" ? (
          <>
            <div className="flex items-center gap-2.5 pr-20">
              <MenuGlyph kind="options" className="h-8 w-8 shrink-0 text-accent-soft" />
              <p className="text-xl font-semibold text-ink">Opciones Avanzadas</p>
            </div>
            <ul className="mt-4 divide-y divide-line">
              <MenuItem
                icon="unlink"
                label="Desconectar tu cuenta de Mettal.io"
                hint="Remover la clave API asociada"
                onClick={() => {
                  setDisconnectError(null);
                  setDisconnected(false);
                  setView("disconnect");
                }}
              />
              <MenuItem
                icon="link"
                label="Conectar tu cuenta de Mettal.io"
                hint="Escanea el código QR de tu clave API."
                onClick={() => onConnectMettal?.()}
              />
            </ul>
            <button
              type="button"
              onClick={() => setView("menu")}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
            >
              Volver
            </button>
          </>
        ) : null}
        {view === "disconnect" ? (
          <>
            <div className="flex items-center gap-2.5 pr-20">
              <MenuGlyph kind="unlink" className="h-8 w-8 shrink-0 text-accent-soft" />
              <p className="text-xl font-semibold text-ink">
                Desconectar tu cuenta de Mettal.io
              </p>
            </div>
            <p className="mt-4 text-sm leading-6 text-ink-muted">
              Desconectarás tu cuenta de Mettal.io. Si luego deseas agregar
              saldo depositando soles o retirar a tu cuenta bancaria deberás
              conectar nuevamente con una cuenta de Mettal
            </p>
            {disconnectError ? (
              <p className="mt-4 text-sm text-ink" role="alert">
                {disconnectError}
              </p>
            ) : disconnected ? (
              <p className="mt-4 text-sm text-accent">
                API key eliminada. Puedes registrar otra cuando la necesites.
              </p>
            ) : !mettalLinked ? (
              <p className="mt-4 text-sm text-ink" role="status">
                No hay una cuenta de Mettal conectada.
              </p>
            ) : disconnectBusy ? (
              <p className="mt-4 text-sm text-ink-muted">
                {mockBiometrics ? "Desconectando…" : "Confirma tu biometría…"}
              </p>
            ) : null}
            <button
              type="button"
              disabled={!mettalLinked}
              onClick={() => void handleDisconnectMettal()}
              className="mt-6 min-h-14 w-full rounded-2xl bg-accent px-5 font-semibold text-surface transition active:scale-[0.98] disabled:opacity-50"
            >
              Desconectar
            </button>
            <button
              type="button"
              onClick={() => setView("advanced")}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
            >
              Volver
            </button>
          </>
        ) : null}
        {view === "activity" ? (
          <>
            <div className="flex items-center gap-2.5 pr-20">
              <MenuGlyph kind="clock" className="h-8 w-8 shrink-0 text-accent-soft" />
              <p className="text-xl font-semibold text-ink">Historial</p>
            </div>
            <ActivityPanel
              vault={vault}
              mockBiometrics={mockBiometrics}
              onVaultUpdated={onVaultUpdated}
            />
            <div className="mt-auto border-t border-line pt-4">
              <button
                type="button"
                onClick={onClose}
                className="w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
              >
                Cerrar
              </button>
            </div>
          </>
        ) : null}
        {view === "network" ? (
          <>
            <div className="flex items-center gap-2.5 pr-20">
              <MenuGlyph kind="gas" className="h-8 w-8 shrink-0 text-accent-soft" />
              <p className="text-xl font-semibold text-ink">Recarga de Red</p>
            </div>
            <div className="mt-6 space-y-6 pb-10">
              {networkStatusMessage ? (
                <p className="text-sm text-ink-muted">{networkStatusMessage}</p>
              ) : network.kind === "error" ? (
                <p className="text-sm text-ink-muted">{network.message}</p>
              ) : network.kind === "ready" ? (
                <>
                  <div className="text-center">
                    <p className="text-[0.7rem] font-medium tracking-[0.22em] text-accent uppercase">
                      Saldo de red
                    </p>
                    <p className="mt-3 flex items-baseline justify-center gap-2 tabular-nums">
                      <span className="text-5xl font-semibold tracking-tight text-ink">
                        {network.penmtFormatted}
                      </span>
                      <span className="text-sm font-medium text-accent-soft">
                        PENMT
                      </span>
                    </p>
                    <p className="mt-3 text-sm text-ink-muted">
                      {network.needsPackSoon
                        ? "Sin envíos disponibles · la próxima recarga es automática"
                        : `Quedan ≈ ${network.approxSends} envío${network.approxSends === 1 ? "" : "s"}`}
                    </p>
                  </div>
                  <div className="space-y-3 text-sm leading-6 text-ink-muted">
                    <p>
                      Cuando se acaba el saldo de
                      red, la recarga es automática y cuesta{" "}
                      <span className="font-semibold text-ink">1 PENMT</span>.
                    </p>
                  </div>
                </>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setView("menu")}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
            >
              Volver
            </button>
          </>
        ) : null}
        {view === "about" ? (
          <>
            <div className="flex items-center gap-2.5 pr-20">
              <MenuGlyph kind="info" className="h-8 w-8 shrink-0 text-accent-soft" />
              <p className="text-xl font-semibold text-ink">Acerca de</p>
            </div>
            <div className="mt-4 space-y-4 text-sm leading-6 text-ink-muted">
              <p>
                tkn.land es una billetera de{" "}
                <span className="font-semibold text-ink">autocustodia</span>
                {" "}(self-custody).
              </p>
              <p>
                Al usar este software, aceptas su uso{" "}
                <span className="font-semibold text-ink">tal cual</span>
                {" "}(as-is) y eximes a los desarrolladores de cualquier
                reclamo por daños, pérdidas o perjuicios derivados de su uso.
              </p>
              <p>
                Tu frase secreta se cifra en este dispositivo con la biometría.
                En el servidor solo se guarda ese cifrado: tkn.land no puede
                leerlo, ni tiene registro de actividad ni contraseñas. Todas
                las operaciones se ejecutan bajo tu control.
              </p>
              <p>
                La misma clave de acceso abre la billetera donde esté
                sincronizada. En un dispositivo nuevo hace falta la frase
                secreta escrita en papel. Sin la clave y sin esa frase,{" "}
                <span className="font-semibold text-ink">
                  los tokens no se pueden recuperar
                </span>
                .
              </p>
              <p>
                Ten cuidado: cualquiera que tenga tu frase secreta puede
                acceder a tu billetera.
              </p>
              <p className="pt-[40px] text-right font-mono text-[0.65rem] text-ink-muted/80">
                Build {__APP_COMMIT__}
                <span className="mx-1.5 text-line">·</span>
                {formatBuiltAt(__APP_BUILT_AT__)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setView("menu")}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
            >
              Volver
            </button>
          </>
        ) : null}
        {view === "backup" ? (
          <BackupFlow
            mockBiometrics={mockBiometrics}
            onRevealSeed={onRevealSeed}
            onBackupCompleted={onBackupCompleted}
            onBack={() => setView("menu")}
          />
        ) : null}
        {view === "simulate" ? (
          <>
            <p className="pr-20 text-xl font-semibold text-ink">Simular dirección</p>
            <form
              className="mt-4 space-y-4 text-sm leading-6 text-ink-muted"
              onSubmit={(event) => {
                event.preventDefault();
                try {
                  setSimulatedAddress(simulateInput);
                  setSimulateError(null);
                  onClose();
                } catch (err) {
                  setSimulateError(
                    err instanceof Error ? err.message : "Dirección inválida.",
                  );
                }
              }}
            >
              <p>
                El saldo y la pantalla de envío leen esta cuenta en Base. La
                billetera de este dispositivo sigue firmando la suya.
              </p>
              <input
                value={simulateInput}
                onChange={(event) => {
                  setSimulateInput(event.target.value);
                  setSimulateError(null);
                }}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="0x…"
                className="w-full rounded-2xl border border-line bg-surface px-4 py-3 font-mono text-xs text-ink outline-none focus:border-accent"
              />
              {simulateError ? (
                <p className="text-sm text-ink" role="alert">
                  {simulateError}
                </p>
              ) : null}
              <button
                type="submit"
                className="min-h-14 w-full rounded-2xl bg-accent px-5 font-semibold text-surface transition active:scale-[0.98]"
              >
                Usar esta dirección
              </button>
              {simulatedAddress ? (
                <button
                  type="button"
                  onClick={() => {
                    setSimulatedAddress(null);
                    setSimulateInput("");
                    setSimulateError(null);
                    onClose();
                  }}
                  className="min-h-14 w-full rounded-2xl border border-line bg-surface px-5 font-semibold text-ink"
                >
                  Quitar simulación
                </button>
              ) : null}
            </form>
            <button
              type="button"
              onClick={() => setView("menu")}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line"
            >
              Volver
            </button>
          </>
        ) : null}
        {view === "restore" ? (
          <>
            <div className="flex items-center gap-2.5 pr-20">
              <MenuGlyph kind="safe" className="h-8 w-8 shrink-0 text-accent-soft" />
              <p className="text-xl font-semibold text-ink">
                Restaurar desde una frase secreta
              </p>
            </div>
            <div className="mt-4 space-y-4 text-sm leading-6 text-ink-muted">
              <p>
                Escribe las 12 palabras que guardaste, en orden y separadas por
                espacios. Esta billetera vacía pasará a usar esa frase.
              </p>
              <textarea
                value={restorePhrase}
                onChange={(event) => {
                  setRestorePhrase(event.target.value);
                  setRestoreError(null);
                }}
                disabled={restoreBusy}
                rows={2}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="palabra1 palabra2 palabra3…"
                className="w-full resize-none rounded-2xl border border-line bg-surface px-4 py-3 text-base leading-6 text-ink outline-none focus:border-accent"
              />
              {restoreError ? (
                <p className="text-sm text-ink" role="alert">
                  {restoreError}
                </p>
              ) : null}
              <button
                type="button"
                disabled={restoreBusy}
                onClick={() => void handleRestoreSeed()}
                className="min-h-14 w-full rounded-2xl bg-accent px-5 font-semibold text-surface transition active:scale-[0.98] disabled:opacity-60"
              >
                {restoreBusy
                  ? mockBiometrics
                    ? "Restaurando…"
                    : "Confirma tu biometría…"
                  : "Restaurar"}
              </button>
            </div>
            <button
              type="button"
              disabled={restoreBusy}
              onClick={() => setView("menu")}
              className="mt-auto w-full rounded-xl border border-line bg-surface py-3 text-ink transition active:bg-line disabled:opacity-60"
            >
              Volver
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function formatBuiltAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function MenuItem({
  icon,
  label,
  hint,
  onClick,
}: {
  icon?: MenuIcon;
  label: string;
  hint: ReactNode;
  onClick?: () => void;
}) {
  const content = (
    <>
      {icon ? <MenuGlyph kind={icon} /> : null}
      <span className="min-w-0">
        <p className="text-ink">{label}</p>
        <div className="text-sm text-ink-muted">{hint}</div>
      </span>
    </>
  );
  const className = icon
    ? "flex w-full items-start gap-3 py-4 text-left"
    : "flex w-full flex-col items-start py-4 text-left";

  return (
    <li>
      {onClick ? (
        <button type="button" onClick={onClick} className={className}>
          {content}
        </button>
      ) : (
        <div className={className}>{content}</div>
      )}
    </li>
  );
}

type MenuIcon = "account" | "clock" | "safe" | "gas" | "info" | "options" | "unlink" | "link";

function MenuGlyph({ kind, className }: { kind: MenuIcon; className?: string }) {
  const common = className ?? "mt-0.5 h-6 w-6 shrink-0 text-accent-soft";
  if (kind === "account") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <circle cx="16" cy="11" r="4" stroke="currentColor" strokeWidth="2.25" />
        <path
          d="M8.5 24.5c1.1-3.8 3.8-5.5 7.5-5.5s6.4 1.7 7.5 5.5"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === "clock") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <circle cx="16" cy="16" r="8" stroke="currentColor" strokeWidth="2.25" />
        <path
          d="M16 11.5V16l3 2"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === "safe") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <path
          fill="currentColor"
          fillRule="evenodd"
          d="M11.2 15.4V10.8a4.8 4.8 0 0 1 9.6 0v4.6h-3V10.8a1.8 1.8 0 0 0-3.6 0v4.6h-3z"
        />
        <path
          fill="currentColor"
          fillRule="evenodd"
          d="M10.2 14h11.6a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2H10.2a2 2 0 0 1-2-2V16a2 2 0 0 1 2-2zm5.8 4.2a1.35 1.35 0 0 1 .62 2.5l.48 2.5h-2.2l.48-2.5a1.35 1.35 0 0 1 .62-2.5z"
        />
      </svg>
    );
  }
  if (kind === "gas") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <rect
          x="7"
          y="8"
          width="11"
          height="16"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="2.25"
        />
        <path
          d="M10.5 12h4"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
        <path
          d="M18 13h3.2a2 2 0 0 1 2 2V22a2 2 0 0 0 2 2H26"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === "options") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <path
          d="M6 11h20M6 21h20"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
        <circle cx="12" cy="11" r="2.4" fill="currentColor" />
        <circle cx="20" cy="21" r="2.4" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "link") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <path
          d="M13 19.5 11.2 21.3a4 4 0 0 1-5.7-5.7L8.3 12.8"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
        <path
          d="M19 12.5 20.8 10.7a4 4 0 0 1 5.7 5.7L23.7 19.2"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (kind === "unlink") {
    return (
      <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
        <path
          d="M13 19.5 11.2 21.3a4 4 0 0 1-5.7-5.7L8.3 12.8"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
        <path
          d="M19 12.5 20.8 10.7a4 4 0 0 1 5.7 5.7L23.7 19.2"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
        <path
          d="M12 12l8 8"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg className={common} viewBox="0 0 32 32" fill="none" aria-hidden>
      <circle cx="16" cy="16" r="8" stroke="currentColor" strokeWidth="2.25" />
      <path
        d="M16 14.5V21"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
      />
      <circle cx="16" cy="11.25" r="1.15" fill="currentColor" />
    </svg>
  );
}
