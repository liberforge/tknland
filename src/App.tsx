import { clientError, reportClientError } from "./lib/client-error";
import { useCallback, useEffect, useRef, useState } from "react";
import { HomeScreen } from "./screens/HomeScreen";
import { MenuSheet } from "./components/MenuSheet";
import { MettalConnectSheet } from "./components/MettalConnectSheet";
import { AcquireDepositSheet } from "./components/AcquireDepositSheet";
import {
  SendScreen,
  type SendScreenMode,
} from "./screens/SendScreen";
import { HandshakeSheet } from "./components/HandshakeSheet";
import { WithdrawSheet } from "./components/WithdrawSheet";
import { SetupScreen } from "./screens/SetupScreen";
import { UnsupportedScreen } from "./screens/UnsupportedScreen";
import {
  canImmediateGet,
  getWebAuthnHostHint,
  isMockBiometrics,
  isPrfSupported,
  WebAuthnCancelled,
} from "./lib/webauthn/prf";
import {
  deleteAppDatabase,
  getActiveDeviceVault,
  requestPersistentStorage,
} from "./lib/vault/db";
import { ensureRemoteVault, markBackupCompleted, createNewDeviceVault, openOrCreateDeviceVault, restoreDeviceVault, withDeviceVaultSeed } from "./lib/vault/ceremony";
import type { DeviceVaultRecord } from "./lib/vault/types";
import { getPrimaryAddress } from "./lib/vault/evm";
import { EVM_CHAIN } from "./lib/evm/config";
import {
  devPresetSimulatedAddress,
  getSimulatedAddress,
  setSimulatedAddress,
  subscribeSimulatedAddress,
  useSimulatedAddress,
} from "./lib/evm/dev-address";
import {
  storeMettalCredentials,
  type MettalCredentials,
} from "./lib/mettal/credentials";
import {
  clearLocationHash,
  forgetPendingHandshake,
  parseHandshakeLink,
  readPendingHandshake,
  rememberPendingHandshake,
  type HandshakeLink,
} from "./lib/protocol/links";
import { getPenmtBalance } from "./lib/evm/penmt";

type BootState =
  | { status: "loading" }
  | { status: "unsupported"; reason?: string }
  | { status: "setup" }
  | { status: "ready"; vault: DeviceVaultRecord };

const mockBiometrics = isMockBiometrics();

export default function App() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<"menu" | "activity">("menu");
  const [mettalOpen, setMettalOpen] = useState(false);
  const [depositOpen, setDepositOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [sendMode, setSendMode] = useState<SendScreenMode | null>(null);
  const [handshakeLink, setHandshakeLink] = useState<HandshakeLink | null>(
    null,
  );
  const [boot, setBoot] = useState<BootState>({ status: "loading" });
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);
  const [homeBalance, setHomeBalance] = useState<string | null>(null);
  /** Same pay link reuses its balance read only inside this window. */
  const consumedHashRef = useRef<{ raw: string; at: number } | null>(null);

  const mettalConnected =
    boot.status === "ready" &&
    (boot.vault.mettalConnected === true || Boolean(boot.vault.mettalCredentials));

  const refreshBalance = useCallback(
    async (
      vault: DeviceVaultRecord,
      options?: { invalidate?: boolean; retries?: number },
    ) => {
      const address = getSimulatedAddress() ?? getPrimaryAddress(vault);
      if (!address) {
        setHomeBalance("0.00");
        return;
      }
      if (options?.invalidate) setHomeBalance(null);

      const attempts = Math.max(1, options?.retries ?? 1);
      for (let i = 0; i < attempts; i++) {
        try {
          const { formatted } = await getPenmtBalance(address);
          setHomeBalance(formatted);
          return;
        } catch (err) {
          reportClientError("balance.refresh", err);
          if (i < attempts - 1) {
            await new Promise((resolve) => setTimeout(resolve, 600));
          }
        }
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;

    (async () => {
      const hostHint = getWebAuthnHostHint();
      if (hostHint) {
        if (!cancelled) {
          setBoot({ status: "unsupported", reason: hostHint });
        }
        return;
      }

      const supported = await isPrfSupported();
      if (cancelled) return;
      if (!supported) {
        setBoot({
          status: "unsupported",
          reason: "El autenticador de la plataforma o PRF no está disponible.",
        });
        return;
      }

      void requestPersistentStorage();

      const vault = await getActiveDeviceVault();
      if (cancelled) return;
      if (vault) {
        setBoot({ status: "ready", vault });
        void refreshBalance(vault);
      } else {
        setBoot({ status: "setup" });
      }
    })().catch((err: unknown) => {
      if (cancelled) return;
      setBoot({
        status: "unsupported",
        reason: clientError(
          "boot",
          err instanceof Error ? err : "Error al iniciar",
        ),
      });
    });

    return () => {
      cancelled = true;
    };
  }, [refreshBalance]);

  useEffect(() => {
    if (boot.status !== "ready" || boot.vault.remoteVaultSeen) return;
    const current = boot.vault;
    let cancelled = false;
    void ensureRemoteVault(current).then((next) => {
      if (cancelled) return;
      if (
        next.remoteVaultSeen === current.remoteVaultSeen &&
        next.passkeyPublicKey === current.passkeyPublicKey
      ) {
        return;
      }
      setBoot({ status: "ready", vault: next });
    });
    return () => {
      cancelled = true;
    };
  }, [boot]);

  useEffect(() => {
    if (!import.meta.env.DEV || boot.status !== "ready") return;
    return subscribeSimulatedAddress(() => {
      void refreshBalance(boot.vault, { invalidate: true });
    });
  }, [boot, refreshBalance]);

  useEffect(() => {
    if (boot.status !== "ready") return;

    const vault = boot.vault;
    const id = window.setInterval(() => {
      void refreshBalance(vault);
    }, 30_000);

    return () => window.clearInterval(id);
  }, [boot, refreshBalance]);

  useEffect(() => {
    // iOS often resumes an already-open page without hashchange, and a later
    // reload can drop the fragment. Re-read on focus, and keep a short-lived
    // copy so the action still opens. A repeated tap of the same link reuses
    // the balance read for 10s, then fetches again.
    const handshakeFreshMs = 10_000;

    function consumeHash() {
      const fromLocation = window.location.hash;
      const raw = parseHandshakeLink(fromLocation)
        ? fromLocation
        : (readPendingHandshake() ?? "");
      if (!raw) return;
      const consumed = consumedHashRef.current;
      const now = Date.now();
      if (consumed?.raw === raw && now - consumed.at < handshakeFreshMs) return;
      const parsed = parseHandshakeLink(raw);
      if (!parsed) return;
      consumedHashRef.current = { raw, at: now };
      rememberPendingHandshake(raw);
      setSendMode(null);
      setDepositOpen(false);
      setWithdrawOpen(false);
      setMettalOpen(false);
      setMenuOpen(false);
      setHandshakeLink(parsed);
    }

    function consumeWhenVisible() {
      if (document.visibilityState === "hidden") return;
      consumeHash();
    }

    consumeHash();
    window.addEventListener("hashchange", consumeHash);
    window.addEventListener("pageshow", consumeWhenVisible);
    window.addEventListener("focus", consumeWhenVisible);
    document.addEventListener("visibilitychange", consumeWhenVisible);
    return () => {
      consumedHashRef.current = null;
      window.removeEventListener("hashchange", consumeHash);
      window.removeEventListener("pageshow", consumeWhenVisible);
      window.removeEventListener("focus", consumeWhenVisible);
      document.removeEventListener("visibilitychange", consumeWhenVisible);
    };
  }, []);

  async function handleSetup(mode: "auto" | "restore" | "create" = "auto") {
    setSetupBusy(true);
    setSetupError(null);
    try {
      const vault =
        mode === "restore"
          ? await restoreDeviceVault()
          : mode === "create"
            ? await createNewDeviceVault()
            : await openOrCreateDeviceVault();
      setBoot({ status: "ready", vault });
      void refreshBalance(vault);
    } catch (err) {
      if (err instanceof WebAuthnCancelled) return;
      const message =
        err instanceof Error ? err.message : "No se pudo abrir la billetera";
      if (/no admite claves de acceso con PRF|does not support/i.test(message)) {
        setBoot({ status: "unsupported", reason: message });
      } else {
        setSetupError(
          clientError(
            `setup.${mode}`,
            err instanceof Error ? err : new Error("No se pudo abrir la billetera"),
          ),
        );
      }
    } finally {
      setSetupBusy(false);
    }
  }

  const handleEnsureVault = useCallback(async (mode?: "restore" | "create") => {
    if (boot.status === "ready") return boot.vault;
    const vault =
      mode === "restore"
        ? await restoreDeviceVault()
        : mode === "create" || mockBiometrics
          ? await createNewDeviceVault()
          : await openOrCreateDeviceVault();
    setBoot({ status: "ready", vault });
    void refreshBalance(vault);
    return vault;
  }, [boot, refreshBalance]);

  async function handleRevealSeed(): Promise<string> {
    if (boot.status !== "ready") {
      throw new Error("La billetera aún no está lista.");
    }
    return withDeviceVaultSeed(boot.vault, (mnemonic) => mnemonic);
  }

  async function handleBackupCompleted(): Promise<void> {
    if (boot.status !== "ready") return;
    const vault = await markBackupCompleted(boot.vault);
    setBoot({ status: "ready", vault });
  }

  const handleMettalCredentials = useCallback(
    async (credentials: MettalCredentials) => {
      if (boot.status !== "ready") {
        throw new Error("La billetera aún no está lista.");
      }

      const vault = await storeMettalCredentials(boot.vault, credentials);
      setBoot({ status: "ready", vault });
    },
    [boot],
  );

  function handleClearIndexedDb() {
    if (!import.meta.env.DEV) return;
    void (async () => {
      try {
        await deleteAppDatabase();
        forgetPendingHandshake();
        clearLocationHash();
        window.location.reload();
      } catch (err) {
        setClearError(
          clientError(
            "setup.clear",
            err instanceof Error ? err : "No se pudo borrar IndexedDB.",
          ),
        );
      }
    })();
  }

  const [mettalContinueTarget, setMettalContinueTarget] = useState<
    "deposit" | "withdraw" | "none"
  >("deposit");

  function handleAdd() {
    if (mettalConnected) {
      setDepositOpen(true);
      return;
    }
    setMettalContinueTarget("deposit");
    setMettalOpen(true);
  }

  function handleWithdraw() {
    if (mettalConnected) {
      setWithdrawOpen(true);
      return;
    }
    setMettalContinueTarget("withdraw");
    setMettalOpen(true);
  }

  function handleConnectMettal() {
    setMettalContinueTarget("none");
    setMettalOpen(true);
  }

  function handleMettalContinue() {
    setMettalOpen(false);
    if (mettalContinueTarget === "none") return;
    if (mettalContinueTarget === "withdraw") {
      setWithdrawOpen(true);
      return;
    }
    setDepositOpen(true);
  }

  const handshakeOpen = handshakeLink !== null;
  const readyVault = boot.status === "ready" ? boot.vault : null;
  const simulatedAddress = useSimulatedAddress();
  const devChainLabel = EVM_CHAIN.id === 8453 ? "Base" : "Sepolia";
  const simulatedPreset = devPresetSimulatedAddress();

  function handleSimulatedLogin() {
    if (!simulatedPreset) return;
    setSimulatedAddress(simulatedPreset);
    void handleSetup("auto");
  }

  return (
    <div className="mx-auto flex min-h-dvh w-full min-w-0 max-w-md flex-col overflow-x-hidden px-5 pb-[max(2.75rem,env(safe-area-inset-bottom))] pt-[max(0.5rem,env(safe-area-inset-top))]">
      <header className="flex min-w-0 items-center justify-between pb-3 pt-0">
        <p className="min-w-0 truncate text-[1.65rem] font-semibold tracking-tight text-ink">
          {import.meta.env.DEV ? (
            <>
              <span className="mr-2 align-middle text-[0.65rem] font-semibold tracking-[0.14em] text-accent uppercase">
                {mockBiometrics ? "Mock" : "Dev"} · {devChainLabel}
                {simulatedAddress ? " · sim" : ""}
              </span>
              tkn.land
            </>
          ) : (
            "tkn.land"
          )}
        </p>
        {boot.status === "ready" ? (
          <button
            type="button"
            aria-label="Abrir menú"
            onClick={() => {
              setMenuView("menu");
              setMenuOpen(true);
            }}
            className="-mr-3 grid h-11 w-11 place-items-center rounded-xl border border-line/80 bg-surface-raised/80 text-ink backdrop-blur-sm transition active:scale-[0.96]"
          >
            <span className="flex w-5 flex-col gap-1.5" aria-hidden>
              <span className="h-0.5 w-full rounded bg-ink" />
              <span className="h-0.5 w-full rounded bg-ink" />
              <span className="h-0.5 w-full rounded bg-ink" />
            </span>
          </button>
        ) : (
          <span className="-mr-3 h-11 w-11" aria-hidden />
        )}
      </header>

      <main className="flex min-w-0 flex-1 flex-col">
        {boot.status === "loading" ? (
          <p className="py-16 text-center text-ink-muted">Cargando…</p>
        ) : null}
        {boot.status === "unsupported" ? (
          <UnsupportedScreen reason={boot.reason} />
        ) : null}
        {boot.status === "setup" && !handshakeOpen ? (
          <SetupScreen
            busy={setupBusy}
            error={setupError}
            chooseAccount={!mockBiometrics && !canImmediateGet()}
            onContinue={() => void handleSetup("auto")}
            onRestore={() => void handleSetup("restore")}
            onCreate={() => void handleSetup("create")}
            mockBiometrics={mockBiometrics}
            simulatedLogin={
              simulatedPreset
                ? {
                    hint: `${simulatedPreset.slice(0, 6)}…${simulatedPreset.slice(-4)}`,
                    onClick: handleSimulatedLogin,
                  }
                : null
            }
          />
        ) : null}
        {boot.status === "setup" && handshakeOpen ? (
          <p className="py-16 text-center text-ink-muted">
            Abre el enlace para continuar…
          </p>
        ) : null}
        {boot.status === "ready" && sendMode == null ? (
          <HomeScreen
            balanceAmount={homeBalance}
            onHistory={() => {
              setMenuView("activity");
              setMenuOpen(true);
            }}
            onAdd={handleAdd}
            onSend={() => setSendMode("send")}
            onRequest={() => setSendMode("request")}
            onWithdraw={handleWithdraw}
          />
        ) : null}
        {boot.status === "ready" && sendMode != null ? (
          <SendScreen
            mode={sendMode}
            vault={boot.vault}
            onBack={() => setSendMode(null)}
            onVaultUpdated={(vault) => {
              setBoot({ status: "ready", vault });
            }}
          />
        ) : null}
      </main>

      {boot.status === "ready" ? (
        <MenuSheet
          open={menuOpen}
          initialView={menuView}
          onClose={() => setMenuOpen(false)}
          onClearIndexedDb={
            import.meta.env.DEV ? handleClearIndexedDb : undefined
          }
          clearError={clearError}
          backupCompleted={boot.vault.backupCompleted}
          mockBiometrics={mockBiometrics}
          vault={boot.vault}
          onVaultUpdated={(updated) => {
            setBoot({ status: "ready", vault: updated });
            void refreshBalance(updated, { invalidate: true, retries: 3 });
          }}
          onRevealSeed={handleRevealSeed}
          onBackupCompleted={handleBackupCompleted}
          onConnectMettal={handleConnectMettal}
        />
      ) : null}

      {boot.status === "ready" ? (
        <>
          <MettalConnectSheet
            open={mettalOpen}
            connected={mettalConnected}
            forceScan={mettalContinueTarget === "none"}
            secureStorageAvailable
            mockBiometrics={mockBiometrics}
            onClose={() => setMettalOpen(false)}
            onContinue={handleMettalContinue}
            onCredentials={handleMettalCredentials}
          />
          <AcquireDepositSheet
            open={depositOpen}
            vault={boot.vault}
            onClose={() => setDepositOpen(false)}
            onVaultUpdated={(vault) => {
              setBoot({ status: "ready", vault });
            }}
            onBalanceConfirmed={(balanceFormatted) => {
              setHomeBalance(balanceFormatted);
            }}
          />
          <WithdrawSheet
            open={withdrawOpen}
            vault={boot.vault}
            onClose={() => setWithdrawOpen(false)}
            onVaultUpdated={(vault) => {
              setBoot({ status: "ready", vault });
            }}
            onBalanceConfirmed={(balanceFormatted) => {
              setHomeBalance(balanceFormatted);
            }}
          />
        </>
      ) : null}

      <HandshakeSheet
        open={handshakeOpen}
        link={handshakeLink}
        vault={readyVault}
        mockBiometrics={mockBiometrics}
        onClose={() => {
          consumedHashRef.current = null;
          forgetPendingHandshake();
          clearLocationHash();
          setHandshakeLink(null);
          if (boot.status === "ready") void refreshBalance(boot.vault);
        }}
        onEnsureVault={handleEnsureVault}
        onVaultUpdated={(vault) => {
          setBoot({ status: "ready", vault });
        }}
        onBalanceRefresh={() => {
          const vault =
            boot.status === "ready" ? boot.vault : null;
          if (vault) {
            void refreshBalance(vault, { invalidate: true, retries: 3 });
            return;
          }
          void getActiveDeviceVault().then((active) => {
            if (active) {
              void refreshBalance(active, { invalidate: true, retries: 3 });
            }
          });
        }}
      />
    </div>
  );
}
