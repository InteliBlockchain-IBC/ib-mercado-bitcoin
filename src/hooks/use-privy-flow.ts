import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { BridgeState, Transaction } from "@/lib/domain/contracts";
import { toSignerError } from "@/components/privy/signer";
import type { PrivySigner, SmartAccountStatus } from "@/components/privy/signer";
import { transactionView, walletView } from "@/lib/client/bridge-view";
import { readPendingHashes, writePendingHashes } from "@/lib/client/pending-hashes";
import type { Perform } from "@/hooks/use-bridge-state";

interface PrivyFlowOptions {
  state: BridgeState | null;
  privyMode: boolean;
  perform: Perform;
  /**
   * Captura a geração autenticada no início de cada operação. O retorno vira `false`
   * em login/logout/reset/troca de conta/desmontagem, impedindo continuações tardias.
   */
  getSessionGuard: () => () => boolean;
  setBusy: Dispatch<SetStateAction<string | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
}

/** Vínculo iniciado para um signer e uma sessão concretos. */
interface LinkRun {
  guard: () => boolean;
  signer: PrivySigner;
  ownerAddress: string | null;
  sessionId: string | null;
}

/** Intenção de vincular depois que o login/signer ficarem prontos, ainda presa à sessão original. */
interface PendingLogin {
  guard: () => boolean;
  signer: PrivySigner;
  ownerAddress: string | null;
  sessionId: string | null;
}

const normalizedAddress = (value: string | null | undefined) => value?.toLowerCase() ?? null;

/** Contrato público do fluxo Privy consumido pela página. */
export interface PrivyFlow {
  signer: PrivySigner | null;
  setSigner: (next: PrivySigner | null) => void;
  pendingHashes: Record<string, string>;
  smartAccountAddress: string | null;
  ownerAddress: string | null;
  walletMismatch: boolean;
  signerReady: boolean;
  aaStatus: SmartAccountStatus | null;
  needsGas: boolean;
  refreshAaStatus: () => void;
  connectWallet: () => void;
  signTransaction: (raw: Transaction) => Promise<void>;
}

/**
 * Fluxo Privy/ERC-4337 da página: signer exposto pelo `PrivyLoader`, vinculação da wallet,
 * assinatura de UserOperations e recuperação de hashes de envios anteriores à persistência no servidor
 * e situação de gas/deploy da smart account.
 */
export function usePrivyFlow({ state, privyMode, perform, getSessionGuard, setBusy, setError, setNotice }: PrivyFlowOptions): PrivyFlow {
  const [signer, setSignerState] = useState<PrivySigner | null>(null);
  const [pendingHashes, setPendingHashes] = useState<Record<string, string>>({});
  const signerRef = useRef<PrivySigner | null>(null);
  const setSigner = useCallback((next: PrivySigner | null) => {
    signerRef.current = next;
    setSignerState(next);
  }, []);
  const mountedRef = useRef(true);
  const guardFactoryRef = useRef(getSessionGuard);
  guardFactoryRef.current = getSessionGuard;
  const captureGuard = useCallback(() => guardFactoryRef.current(), []);
  const activeLinkRef = useRef<LinkRun | null>(null);
  const pendingLoginRef = useRef<PendingLogin | null>(null);
  const busyOwnerRef = useRef<object | null>(null);
  const wallet = walletView(state);
  const smartAccountAddress = wallet?.address ?? null;
  const ownerAddress = wallet?.ownerAddress ?? null;
  const linkedOwner = ownerAddress?.toLowerCase() ?? null;
  const sessionId = state?.sessionId ?? null;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // A EOA Privy é apenas a assinante: compara-se com `ownerAddress`, não com o endereço da smart account.
  const walletMismatch = privyMode && !!wallet?.active && !!signer?.ownerAddress && !!linkedOwner && signer.ownerAddress.toLowerCase() !== linkedOwner;
  const [aaStatus, setAaStatus] = useState<SmartAccountStatus | null>(null);
  const [aaStatusTick, setAaStatusTick] = useState(0);
  const needsGas = privyMode && !!aaStatus && aaStatus.balanceWei === 0n && !!smartAccountAddress && aaStatus.address.toLowerCase() === smartAccountAddress.toLowerCase();
  const refreshAaStatus = useCallback(() => setAaStatusTick((value) => value + 1), []);

  const claimBusy = useCallback((owner: object, key: string) => {
    busyOwnerRef.current = owner;
    setBusy(key);
  }, [setBusy]);

  // Só libera o busy que esta continuação ainda possui; outra ação pode ter assumido o indicador.
  const releaseBusy = useCallback((owner: object, key: string) => {
    if (busyOwnerRef.current !== owner) return;
    busyOwnerRef.current = null;
    setBusy((current) => (current === key ? null : current));
  }, [setBusy]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeLinkRef.current = null;
      pendingLoginRef.current = null;
    };
  }, []);

  useEffect(() => { setPendingHashes(readPendingHashes()); }, []);

  // Sessão nova invalida qualquer continuação pendente, inclusive com o mesmo email.
  useEffect(() => { setAaStatus(null); }, [sessionId]);

  // Hashes guardados localmente só servem enquanto a operação ainda espera o registro do envio.
  useEffect(() => {
    if (!state?.user) return;
    setPendingHashes((current) => {
      const kept = Object.fromEntries(Object.entries(current).filter(([id]) => state.transactions.some((tx) => tx.id === id && tx.status === "awaiting_user_signature")));
      if (Object.keys(kept).length === Object.keys(current).length) return current;
      writePendingHashes(kept);
      return kept;
    });
  }, [state]);

  // Saldo de ETH e deploy da smart account (leitura via proxy `/api/rpc`). Reconsulta quando há
  // nova assinatura pendente ou quando o usuário pede, para avisar antes de assinar.
  const awaitingCount = state?.transactions.filter((tx) => tx.status === "awaiting_user_signature").length ?? 0;
  const canReadChain = privyMode && !!wallet?.active && !!smartAccountAddress && !!signer?.ready && !!state?.user;
  useEffect(() => {
    if (!canReadChain || !signer || !smartAccountAddress) { setAaStatus(null); return; }
    const guard = captureGuard();
    const intendedSigner = signer;
    const sessionAtStart = sessionIdRef.current;
    let cancelled = false;
    signer.getSmartAccountStatus(smartAccountAddress)
      .then((status) => {
        if (cancelled || !mountedRef.current || !guard() || signerRef.current !== intendedSigner || sessionIdRef.current !== sessionAtStart) return;
        setAaStatus(status);
      })
      .catch(() => {
        if (cancelled || !mountedRef.current || !guard() || signerRef.current !== intendedSigner || sessionIdRef.current !== sessionAtStart) return;
        setAaStatus(null);
      });
    return () => { cancelled = true; };
  }, [canReadChain, signer, smartAccountAddress, awaitingCount, aaStatusTick, sessionId, captureGuard]);

  const linkWallet = useCallback(async (run: LinkRun) => {
    if (!mountedRef.current || activeLinkRef.current !== run || !run.guard()) return;
    if (!run.sessionId) {
      if (activeLinkRef.current === run) activeLinkRef.current = null;
      return;
    }
    // O PrivyRoot memoiza o signer por (ready, authenticated, ownerAddress): um rerender normal
    // preserva a referência. A comparação por identidade aborta só troca real de signer/conta.
    const signerOwner = normalizedAddress(signerRef.current?.ownerAddress);
    if (signerRef.current !== run.signer || !run.signer.ready || !run.signer.authenticated || signerOwner !== normalizedAddress(run.ownerAddress)) {
      if (activeLinkRef.current === run) activeLinkRef.current = null;
      return;
    }
    claimBusy(run, "link");
    let token: string | null = null;
    try { token = await run.signer.getAccessToken(); } catch { token = null; }
    const stillCurrent = mountedRef.current
      && run.guard()
      && activeLinkRef.current === run
      && run.sessionId === sessionIdRef.current
      && signerRef.current === run.signer
      && run.signer.authenticated
      && normalizedAddress(run.signer.ownerAddress) === normalizedAddress(run.ownerAddress);
    if (!stillCurrent) {
      if (activeLinkRef.current === run) activeLinkRef.current = null;
      releaseBusy(run, "link");
      return;
    }
    if (!token) {
      if (activeLinkRef.current === run) activeLinkRef.current = null;
      setError("Não foi possível obter a sessão Privy. Conecte a wallet novamente.");
      releaseBusy(run, "link");
      return;
    }
    // O body usa o sessionId capturado antes do await; a continuação só despacha se a sessão local ainda for a mesma.
    const applied = await perform("link", "/api/wallet/link", { privyAccessToken: token, expectedSessionId: run.sessionId });
    releaseBusy(run, "link");
    if (activeLinkRef.current === run) activeLinkRef.current = null;
    if (!mountedRef.current || !run.guard() || run.sessionId !== sessionIdRef.current || signerRef.current !== run.signer) return;
    if (applied) setNotice("Smart account vinculada. Ela existe na Sepolia: use somente ativos de teste e envie ETH Sepolia para o endereço da smart account para pagar o gas.");
  }, [claimBusy, perform, releaseBusy, setError, setNotice]);

  // Guarda/sessão/signer trocados cancelam vínculos pendentes antes de qualquer continuação.
  // Roda após toda renderização: um reset pode invalidar a geração sem mudar `state`/`signer`.
  useEffect(() => {
    const pending = pendingLoginRef.current;
    if (pending && (!pending.guard() || pending.sessionId !== sessionId)) pendingLoginRef.current = null;
    const active = activeLinkRef.current;
    if (active && (!active.guard() || active.sessionId !== sessionId || signerRef.current !== active.signer)) {
      activeLinkRef.current = null;
      releaseBusy(active, "link");
    }
  });

  useEffect(() => {
    const pending = pendingLoginRef.current;
    if (!pending) return;
    const current = signer;
    if (!current) return;
    if (!pending.guard() || pending.sessionId !== sessionId) { pendingLoginRef.current = null; return; }
    // Trocar para outra conta durante o login não pode continuar a intenção antiga.
    const intendedOwner = normalizedAddress(pending.ownerAddress);
    const currentOwner = normalizedAddress(current.ownerAddress);
    if (intendedOwner && currentOwner && intendedOwner !== currentOwner) { pendingLoginRef.current = null; return; }
    if (!current.ready || !current.authenticated || !current.ownerAddress) return;
    pendingLoginRef.current = null;
    const run: LinkRun = { guard: pending.guard, signer: current, ownerAddress: current.ownerAddress, sessionId: pending.sessionId };
    activeLinkRef.current = run;
    void linkWallet(run);
  }, [signer, sessionId, linkWallet]);

  function connectWallet() {
    const current = signerRef.current;
    if (!current?.ready) return;
    setError(""); setNotice("");
    const currentSession = sessionIdRef.current;
    const active = activeLinkRef.current;
    if (active && active.guard() && active.signer === current && active.sessionId === currentSession) return;
    const pending = pendingLoginRef.current;
    if (pending && pending.guard() && pending.signer === current && pending.sessionId === currentSession) return;
    const guard = captureGuard();
    if (current.authenticated && current.ownerAddress) {
      pendingLoginRef.current = null;
      const run: LinkRun = { guard, signer: current, ownerAddress: current.ownerAddress, sessionId: currentSession };
      activeLinkRef.current = run;
      void linkWallet(run);
      return;
    }
    pendingLoginRef.current = { guard, signer: current, ownerAddress: current.ownerAddress, sessionId: currentSession };
    if (!current.authenticated) current.login();
    else setNotice("Preparando sua embedded wallet. A vinculação continua automaticamente.");
  }

  async function signTransaction(raw: Transaction) {
    const tx = transactionView(raw);
    const key = `sign-${tx.id}`;
    const legacyHash = pendingHashes[tx.id];
    const guard = captureGuard();
    const intendedSigner = signer;
    const sessionAtStart = sessionIdRef.current;
    const ownerAtStart = normalizedAddress(intendedSigner?.ownerAddress);
    const operation = { key };
    if (!legacyHash) {
      const request = tx.signatureRequest;
      if (!request) { setError("O servidor ainda não enviou os dados para assinatura. Aguarde a próxima atualização."); return; }
      if (!signer?.authenticated) { setError("Conecte sua wallet Privy antes de assinar."); return; }
      if (walletMismatch) { setError("A wallet Privy conectada não é a assinante vinculada a esta conta. Entre com a mesma conta Privy."); return; }
      const target = { smartAccount: request.smartAccount ?? smartAccountAddress ?? "", ownerAddress: request.ownerAddress ?? ownerAddress ?? "" };
      if (smartAccountAddress && target.smartAccount.toLowerCase() !== smartAccountAddress.toLowerCase()) { setError("Smart account divergente do servidor. Atualize a página."); return; }
      claimBusy(operation, key); setError(""); setNotice("");
      try {
        await signer.sendUserOperation(tx.id, request, target);
      } catch (err) {
        if (!mountedRef.current || !guard() || signerRef.current !== intendedSigner || sessionIdRef.current !== sessionAtStart) {
          releaseBusy(operation, key);
          return;
        }
        const signerError = toSignerError(err);
        setError(signerError.message);
        if (signerError.code === "no_eth" || signerError.code === "insufficient_gas") setAaStatusTick((value) => value + 1);
        releaseBusy(operation, key);
        return;
      }
      if (!mountedRef.current || !guard() || signerRef.current !== intendedSigner || sessionIdRef.current !== sessionAtStart || normalizedAddress(signerRef.current?.ownerAddress) !== ownerAtStart) {
        releaseBusy(operation, key);
        return;
      }
    } else if (!mountedRef.current || !guard() || signerRef.current !== intendedSigner || sessionIdRef.current !== sessionAtStart) {
      return;
    }
    const next = legacyHash
      ? await perform(key, `/api/transfers/${encodeURIComponent(tx.id)}/submission`, { userOpHash: legacyHash })
      : await perform(key, "/api/reconciliation/advance");
    releaseBusy(operation, key);
    if (!mountedRef.current || !guard() || signerRef.current !== intendedSigner || sessionIdRef.current !== sessionAtStart) return;
    if (next) {
      setAaStatusTick((value) => value + 1);
      setNotice("UserOperation registrada. O servidor acompanha a transmissão e o recibo na Sepolia.");
    } else if (!legacyHash) {
      setError((message) => `${message} A UserOperation já foi registrada. Atualize o estado para acompanhar o envio.`);
    }
  }

  /** Signer pronto para assinar com a mesma EOA vinculada à conta. */
  const signerReady = !!signer?.ready && !!signer.authenticated && !!signer.ownerAddress && !walletMismatch;

  return {
    signer,
    setSigner,
    pendingHashes,
    smartAccountAddress,
    ownerAddress,
    walletMismatch,
    signerReady,
    aaStatus,
    needsGas,
    refreshAaStatus,
    connectWallet,
    signTransaction,
  };
}
