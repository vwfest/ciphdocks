import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { ChainId } from "../dex/quotes";
import type { useWallets } from "./WalletBar";
import { PresetRow } from "./Presets";
import { CopyAddress } from "./CopyAddress.tsx";
import { TreasuryCliffBadge } from "./TreasuryCliffBadge.tsx";
import {
  FAIR_LAUNCH_MIN_AUCTION_BPS,
  MAX_BIDDERS,
  ONE_YEAR_CLIFF_SECS,
  SOLANA_DEVNET_DEPLOYER,
  SOLANA_DEVNET_PROGRAM_ID,
  SOLANA_DEVNET_USDC_DECIMALS,
  SOLANA_DEVNET_USDC_MINT,
  SPL_TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  auctionPda,
  buildClaimIx,
  buildClearAuctionIx,
  buildCommitBidIx,
  buildCreateAccountWithSeedIx,
  buildCreateAtaIdempotentIx,
  buildCreateFairLaunchAtomicIx,
  buildCreateFairLaunchAtomicWithLpIx,
  computeLpUsdcAmount,
  RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
  ZERO_PUBKEY_BASE58,
  buildSetComputeUnitLimitIx,
  buildEmergencyCancelIx,
  buildInitializeIx,
  buildInitializeMint2Ix,
  buildMintToIx,
  buildRevealBidIx,
  buildRevokeMintAuthorityIx,
  buildSettleBidIx,
  buildSettleCreatorIx,
  bytesToHex,
  canWalletBidOnLaunch,
  computeSolanaBidCommitment,
  computeSubmissionCliffTs,
  createWithSeedAddress,
  deriveLaunchPhase,
  devnetAddressExplorerUrl,
  devnetTxExplorerUrl,
  fetchBidAccountExists,
  fetchDevnetClockUnixTs,
  fetchDevnetProgramState,
  fetchLiveConfigPda,
  fetchSplMintAndBalance,
  fetchSplMints,
  clearDevnetRpcCache,
  DevnetRpcError,
  describeTreasuryStatus,
  formatBaseUnits,
  formatClearingPriceUsdc,
  formatSolanaProgramError,
  generateCanonicalSalt,
  getMinimumRentForMint,
  hexToBytes,
  isNonZeroSolanaAddress,
  isValidSolanaAddress,
  parseCliffDays,
  parseDecimalToBaseUnits,
  signAndSendDevnetTx,
  treasuryPda,
  validateDeadlines,
  validateFairLaunchAllocation,
  type DevnetProgramState,
  type LaunchPhase,
  type MintInspection,
  type OnChainAuction,
  type OnChainTreasuryVault,
  type SplMintInfo,
  type SolanaInstruction,
} from "../solana/devnet.ts";
import {
  clearPendingBidReceipt,
  exportReceiptJson,
  loadBidReceipt,
  loadPendingBidReceipt,
  parseAndVerifyReceiptJson,
  promotePendingBidReceipt,
  saveBidReceipt,
  savePendingBidReceipt,
  type SealedBidReceipt,
} from "../solana/receipts.ts";
import {
  DEFAULT_DEVNET_COMMIT_MINUTES,
  DEFAULT_DEVNET_REVEAL_MINUTES,
  computeLaunchAllocationDisplay,
  formatRevealWindowLabel,
  hashedBidSummary,
  receiptWalletMismatchMessage,
  saltBackupFilename,
} from "../solana/launch-ux.ts";

type WalletsHook = ReturnType<typeof useWallets>;
type PanelMode = "launches" | "create";
type TokenSourceMode = "mint_new" | "existing";

interface LocalTokenMeta {
  name: string;
  symbol: string;
  decimals: number;
}

const TOKEN_META_STORAGE_KEY = "ciphdocks:solana-devnet:token-meta:v1";

function loadTokenMetaMap(): Record<string, LocalTokenMeta> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(TOKEN_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveTokenMeta(mint: string, meta: LocalTokenMeta): void {
  if (typeof window === "undefined") return;
  try {
    const map = loadTokenMetaMap();
    map[mint] = meta;
    window.localStorage.setItem(TOKEN_META_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

function shortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

function toDatetimeLocalValue(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    "T" +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
}

function parseDatetimeLocalSec(val: string): bigint | null {
  if (!val) return null;
  const ms = new Date(val).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return BigInt(Math.floor(ms / 1000));
}

function formatDualTime(unixSec: bigint): string {
  const ms = Number(unixSec) * 1000;
  if (!Number.isFinite(ms)) return String(unixSec);
  const d = new Date(ms);
  const local = d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const utc = d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  return local + " (" + utc + ")";
}

function phaseLabel(phase: LaunchPhase): string {
  switch (phase) {
    case "commit_open":
      return "Commit Open";
    case "reveal_open":
      return "Reveal Open";
    case "ready_to_clear":
      return "Ready to Clear";
    case "cleared":
      return "Cleared";
    case "cancelled":
      return "Cancelled";
  }
}

function walletErrMessage(e: unknown): string {
  const err = e as { code?: number | string; message?: string } | null;
  const msg = typeof err?.message === "string" ? err.message : String(e ?? "Transaction failed.");
  if (err?.code === 4001 || /reject|declin|cancel|denied|user closed/i.test(msg)) {
    return "Transaction was rejected in your Solana wallet. No on-chain changes were made.";
  }
  return formatSolanaProgramError(msg).slice(0, 320);
}

function triggerJsonDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

interface ReviewSummary {
  auctionId: bigint;
  needsInitialize: boolean;
  launchMint: string;
  mintDecimals: number;
  saleSupplyBase: bigint;
  saleSupplyFormatted: string;
  maxBudgetBase: bigint;
  maxBudgetFormatted: string;
  minRaiseQuoteAmountBase: bigint;
  minRaiseQuoteAmountFormatted: string;
  commitDeadline: bigint;
  revealDeadline: bigint;
  sellerLaunchAta: string;
  treasuryLock?: {
    lockedAmountBase: bigint;
    lockedAmountFormatted: string;
    cliffTs: bigint;
    cliffDays: bigint;
    agentSpender: string;
    epochDurationSecs: bigint;
    epochSpendCapBase: bigint;
    epochSpendCapFormatted: string;
  };
  autoLp?: {
    lpReserveAmountBase: bigint;
    lpReserveAmountFormatted: string;
    lpQuoteBps: number;
  };
}

// Public on-chain display data retained across tab switches if a refresh is rate-limited.
let lastGoodDevnetState: DevnetProgramState | null = null;

export function ForwardLaunchPanel({
  chain,
  onSelectChain,
  wallets,
  initialMode = "launches",
}: {
  chain: ChainId;
  onSelectChain?: (next: ChainId) => void;
  wallets: WalletsHook;
  initialMode?: PanelMode;
}) {
  const solanaAddress = wallets.state.solana.address;
  const solanaWallet = wallets.state.solana.wallet;

  const [mode, setMode] = useState<PanelMode>(initialMode);
  const [state, setState] = useState<DevnetProgramState>(() => lastGoodDevnetState ?? {
    config: null,
    auctions: [],
    bids: [],
    credits: [],
    treasuries: [],
    lpReserves: [],
  });
  const [loadingState, setLoadingState] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [showingStaleState, setShowingStaleState] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tokenMeta, setTokenMeta] = useState<Record<string, LocalTokenMeta>>(() => loadTokenMetaMap());
  const [mintDecimalsMap, setMintDecimalsMap] = useState<Record<string, number>>({});
  const [mintInfoMap, setMintInfoMap] = useState<Record<string, SplMintInfo>>({});
  const [nowSec, setNowSec] = useState<bigint>(() => BigInt(Math.floor(Date.now() / 1000)));

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<{ label: string; sig: string; confirmed: boolean } | null>(null);

  const [tokenSource, setTokenSource] = useState<TokenSourceMode>("mint_new");
  const [newName, setNewName] = useState("CiphTest Token");
  const [newSymbol, setNewSymbol] = useState("CTEST");
  const [newDecimals, setNewDecimals] = useState("6");
  const [newSupply, setNewSupply] = useState("1000000");
  const [revokeMintAuthority, setRevokeMintAuthority] = useState(true);
  const [mintTxSig, setMintTxSig] = useState<string | null>(null);

  const [mintInput, setMintInput] = useState("");
  const [mintInspection, setMintInspection] = useState<MintInspection | null>(null);
  const [inspectingMint, setInspectingMint] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);

  const [saleSupplyInput, setSaleSupplyInput] = useState("600000");
  const [lockedTreasuryInput, setLockedTreasuryInput] = useState("200000");
  const [cliffDaysPreset, setCliffDaysPreset] = useState("365");
  const [agentSpenderInput, setAgentSpenderInput] = useState("");
  const [epochCapInput, setEpochCapInput] = useState("5000");
  const [maxBidUsdcInput, setMaxBidUsdcInput] = useState("50");
  const [minRaiseUsdcInput, setMinRaiseUsdcInput] = useState("10");
  const [lpReserveInput, setLpReserveInput] = useState("200000");
  const [lpQuoteBpsInput, setLpQuoteBpsInput] = useState("5000");
  const [lpQuotePercentInput, setLpQuotePercentInput] = useState("50");
  const [commitInput, setCommitInput] = useState(() =>
    toDatetimeLocalValue(Math.floor(Date.now() / 1000) + DEFAULT_DEVNET_COMMIT_MINUTES * 60),
  );
  const [revealInput, setRevealInput] = useState(() =>
    toDatetimeLocalValue(Math.floor(Date.now() / 1000) + DEFAULT_DEVNET_REVEAL_MINUTES * 60),
  );
  const [reviewSummary, setReviewSummary] = useState<ReviewSummary | null>(null);

  const [bidPriceUsdc, setBidPriceUsdc] = useState("0.01");
  const [activeReceipt, setActiveReceipt] = useState<SealedBidReceipt | null>(null);
  const [pendingReceipt, setPendingReceipt] = useState<SealedBidReceipt | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => {
      setNowSec(BigInt(Math.floor(Date.now() / 1000)));
    }, 5000);
    return () => window.clearInterval(id);
  }, []);

  const mintDecimalsRef = useRef(mintDecimalsMap);
  const pendingMintsRef = useRef(new Set<string>());
  const refreshSeqRef = useRef(0);
  useEffect(() => {
    mintDecimalsRef.current = mintDecimalsMap;
  }, [mintDecimalsMap]);

  const refreshOnChain = useCallback(async (forceRefresh = false) => {
    const seq = ++refreshSeqRef.current;
    if (forceRefresh) clearDevnetRpcCache();
    setLoadingState(true);
    setStateError(null);
    setShowingStaleState(false);
    try {
      const next = await fetchDevnetProgramState(SOLANA_DEVNET_PROGRAM_ID);
      if (seq !== refreshSeqRef.current) return;
      lastGoodDevnetState = next;
      setState(next);
      if (next.auctions.length > 0) {
        setSelectedId((prev) =>
          prev && next.auctions.some((a) => a.id.toString() === prev)
            ? prev
            : next.auctions[0].id.toString(),
        );
      }
      const uniqueMints = Array.from(new Set(next.auctions.map((a) => a.launchMint)));
      const missingMints = uniqueMints.filter(
        (m) => mintDecimalsRef.current[m] === undefined && !pendingMintsRef.current.has(m),
      );
      if (missingMints.length > 0) {
        for (const m of missingMints) pendingMintsRef.current.add(m);
        void fetchSplMints(missingMints)
          .then((mints) => {
            if (mints.length === 0) return;
            const decimals = Object.fromEntries(mints.map((m) => [m.address, m.decimals]));
            mintDecimalsRef.current = { ...mintDecimalsRef.current, ...decimals };
            setMintDecimalsMap((prev) => ({ ...prev, ...decimals }));
            setMintInfoMap((prev) => ({
              ...prev,
              ...Object.fromEntries(mints.map((m) => [m.address, m])),
            }));
          })
          .catch(() => {})
          .finally(() => {
            for (const m of missingMints) pendingMintsRef.current.delete(m);
          });
      }
    } catch (e) {
      if (seq !== refreshSeqRef.current) return;
      if (e instanceof DevnetRpcError && e.status === 429 && lastGoodDevnetState) {
        setState(lastGoodDevnetState);
        setShowingStaleState(true);
        setStateError(
          "Solana Devnet RPC is temporarily busy (HTTP 429). Showing previously loaded launches. Tap Refresh Devnet in a few seconds.",
        );
      } else {
        setStateError(walletErrMessage(e));
      }
    } finally {
      if (seq === refreshSeqRef.current) setLoadingState(false);
    }
  }, []);

  useEffect(() => {
    void refreshOnChain();
  }, [refreshOnChain]);

  const selectedAuction: OnChainAuction | null = useMemo(() => {
    if (state.auctions.length === 0) return null;
    return state.auctions.find((a) => a.id.toString() === selectedId) ?? state.auctions[0];
  }, [state.auctions, selectedId]);

  const selectedBid = useMemo(() => {
    if (!selectedAuction || !solanaAddress) return null;
    return (
      state.bids.find(
        (b) => b.auctionId === selectedAuction.id && b.bidder === solanaAddress,
      ) ?? null
    );
  }, [state.bids, selectedAuction, solanaAddress]);

  const selectedTreasury: OnChainTreasuryVault | null = useMemo(() => {
    if (!selectedAuction) return null;
    return state.treasuries.find((t) => t.auctionId === selectedAuction.id) ?? null;
  }, [state.treasuries, selectedAuction]);

  const selectedMintInfo: SplMintInfo | null = useMemo(() => {
    if (!selectedAuction) return null;
    return mintInfoMap[selectedAuction.launchMint] ?? null;
  }, [mintInfoMap, selectedAuction]);

  const [derivedTreasuryPda, setDerivedTreasuryPda] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedAuction) {
      setDerivedTreasuryPda(null);
      return;
    }
    if (selectedTreasury?.address) {
      setDerivedTreasuryPda(selectedTreasury.address);
      return;
    }
    let cancelled = false;
    treasuryPda(selectedAuction.id, selectedAuction.launchMint, SOLANA_DEVNET_PROGRAM_ID)
      .then(([addr]) => {
        if (!cancelled) setDerivedTreasuryPda(addr);
      })
      .catch(() => {
        if (!cancelled) setDerivedTreasuryPda(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAuction, selectedTreasury]);

  const creatorBidGuard = useMemo(() => {
    if (!selectedAuction) return { allowed: false, reason: "Select a launch first." };
    return canWalletBidOnLaunch(solanaAddress, selectedAuction.creator);
  }, [selectedAuction, solanaAddress]);

  const createAllocationPreview = useMemo(() => {
    const dec = mintInspection?.mint.decimals ?? 6;
    try {
      const auctionSupply = parseDecimalToBaseUnits(saleSupplyInput, dec);
      const liquidityReserve = lpReserveInput.trim() ? parseDecimalToBaseUnits(lpReserveInput, dec) : 0n;
      const lockedTreasury = mintInspection
        ? mintInspection.mint.supply - auctionSupply - liquidityReserve
        : lockedTreasuryInput.trim()
          ? parseDecimalToBaseUnits(lockedTreasuryInput, dec)
          : 0n;
      if (lockedTreasury <= 0n) {
        throw new Error(
          "Leave some tokens for the Team 1-Year Lock: the public auction and auto-liquidity reserve must add up to less than the total supply.",
        );
      }
      const cliffDays = parseCliffDays(cliffDaysPreset);
      const alloc = validateFairLaunchAllocation({
        auctionSupply,
        liquidityReserve,
        lockedTreasury,
        teamTgeUnlock: 0n,
        cliffSecs: cliffDays * 86_400n,
      });
      return { ok: true as const, alloc, auctionSupply, liquidityReserve, lockedTreasury, cliffDays };
    } catch (e) {
      return { ok: false as const, error: walletErrMessage(e) };
    }
  }, [mintInspection, saleSupplyInput, lockedTreasuryInput, lpReserveInput, cliffDaysPreset]);

  const selectedCredits = useMemo(() => {
    if (!selectedAuction || !solanaAddress) return [];
    return state.credits.filter(
      (c) => c.auctionId === selectedAuction.id && c.owner === solanaAddress && c.amount > 0n,
    );
  }, [state.credits, selectedAuction, solanaAddress]);

  useEffect(() => {
    if (!selectedAuction || !solanaAddress) {
      setActiveReceipt(null);
      setPendingReceipt(null);
      return;
    }
    const saved = loadBidReceipt(SOLANA_DEVNET_PROGRAM_ID, selectedAuction.address, solanaAddress);
    const pending = loadPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, selectedAuction.address, solanaAddress);
    setActiveReceipt(saved);
    setPendingReceipt(pending);
  }, [selectedAuction, solanaAddress]);

  const inspectMintAddress = useCallback(
    async (addr: string) => {
      const trimmed = addr.trim();
      setMintError(null);
      setMintInspection(null);
      if (!trimmed) return;
      if (!isValidSolanaAddress(trimmed)) {
        setMintError("Enter a valid Base58 Solana Devnet mint address.");
        return;
      }
      if (trimmed === SOLANA_DEVNET_USDC_MINT) {
        setMintError("Launch token mint cannot be Devnet USDC. Use your own standard SPL token mint.");
        return;
      }
      setInspectingMint(true);
      try {
        const res = await fetchSplMintAndBalance(trimmed, solanaAddress);
        setMintInspection(res);
        setMintDecimalsMap((prev) => ({ ...prev, [trimmed]: res.mint.decimals }));
        setMintInfoMap((prev) => ({ ...prev, [trimmed]: res.mint }));
      } catch (e) {
        setMintError(walletErrMessage(e));
      } finally {
        setInspectingMint(false);
      }
    },
    [solanaAddress],
  );

  useEffect(() => {
    if (mintInput.trim() && solanaAddress && mintInspection && !mintInspection.ownerAta) {
      void inspectMintAddress(mintInput);
    }
  }, [solanaAddress, mintInput, mintInspection, inspectMintAddress]);

  function applyRecommendedSplit(total: bigint, decimals: number, enableLiquidity = true) {
    const auction = (total * 60n) / 100n;
    const liquidity = enableLiquidity ? (total * 20n) / 100n : 0n;
    const team = total - auction - liquidity;
    setSaleSupplyInput(formatBaseUnits(auction, decimals).replace(/,/g, ""));
    setLpReserveInput(formatBaseUnits(liquidity, decimals).replace(/,/g, ""));
    setLockedTreasuryInput(formatBaseUnits(team, decimals).replace(/,/g, ""));
    if (enableLiquidity && (!minRaiseUsdcInput.trim() || Number(minRaiseUsdcInput) <= 0)) {
      setMinRaiseUsdcInput("10");
    }
  }

  function applyDeadlinePreset(commitMins: number, revealMins: number) {
    const base = Math.floor(Date.now() / 1000);
    setCommitInput(toDatetimeLocalValue(base + commitMins * 60));
    setRevealInput(toDatetimeLocalValue(base + revealMins * 60));
  }

  async function handleMintNewToken() {
    setActionError(null);
    setMintError(null);
    setStatusMsg(null);
    if (!solanaAddress) {
      setActionError("Connect Phantom or Solflare first to mint a Devnet SPL token.");
      return;
    }
    const dec = Number.parseInt(newDecimals, 10);
    if (!Number.isInteger(dec) || dec < 0 || dec > 9) {
      setMintError("Decimals must be an integer between 0 and 9.");
      return;
    }
    let totalSupplyBase: bigint;
    try {
      totalSupplyBase = parseDecimalToBaseUnits(newSupply, dec);
      if (totalSupplyBase <= 0n) throw new Error("Total supply must be greater than 0.");
    } catch (e) {
      setMintError(walletErrMessage(e));
      return;
    }

    setBusyAction("mint");
    try {
      const rand = new Uint8Array(8);
      crypto.getRandomValues(rand);
      const seed = "cd-" + bytesToHex(rand);
      const mintAddress = await createWithSeedAddress(solanaAddress, seed, SPL_TOKEN_PROGRAM_ID);
      const creatorAta = await associatedTokenAddress(solanaAddress, mintAddress);
      const rentLamports = await getMinimumRentForMint();

      const ixs: SolanaInstruction[] = [
        buildCreateAccountWithSeedIx({
          payer: solanaAddress,
          newAccount: mintAddress,
          base: solanaAddress,
          seed,
          lamports: rentLamports,
          space: 82n,
          owner: SPL_TOKEN_PROGRAM_ID,
        }),
        buildInitializeMint2Ix({
          mint: mintAddress,
          decimals: dec,
          mintAuthority: solanaAddress,
        }),
        buildCreateAtaIdempotentIx({
          payer: solanaAddress,
          owner: solanaAddress,
          mint: mintAddress,
          ata: creatorAta,
        }),
        buildMintToIx({
          mint: mintAddress,
          destination: creatorAta,
          authority: solanaAddress,
          amount: totalSupplyBase,
        }),
      ];
      if (revokeMintAuthority) {
        ixs.push(
          buildRevokeMintAuthorityIx({
            mint: mintAddress,
            currentAuthority: solanaAddress,
          }),
        );
      }

      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: ixs,
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });

      const meta: LocalTokenMeta = {
        name: newName.trim() || "Devnet Token",
        symbol: (newSymbol.trim() || "SPL").toUpperCase().slice(0, 12),
        decimals: dec,
      };
      saveTokenMeta(mintAddress, meta);
      setTokenMeta((prev) => ({ ...prev, [mintAddress]: meta }));
      setMintDecimalsMap((prev) => ({ ...prev, [mintAddress]: dec }));
      setMintTxSig(sig);
      setLastTx({ label: revokeMintAuthority ? "Minted Fixed-Supply Devnet SPL Token" : "Minted Devnet SPL Token", sig, confirmed });
      setMintInput(mintAddress);
      applyRecommendedSplit(totalSupplyBase, dec, lpReserveInput.trim() !== "" && lpReserveInput.trim() !== "0");
      setMintInspection({
        mint: {
          address: mintAddress,
          owner: SPL_TOKEN_PROGRAM_ID,
          decimals: dec,
          supply: totalSupplyBase,
          isInitialized: true,
          mintAuthority: revokeMintAuthority ? null : solanaAddress,
          mintAuthorityRevoked: revokeMintAuthority,
          freezeAuthority: null,
          freezeAuthorityRevoked: true,
        },
        ownerAta: creatorAta,
        ownerBalance: totalSupplyBase,
      });
      setStatusMsg(null);
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleOpenReviewModal() {
    setActionError(null);
    if (!solanaAddress) {
      setActionError("Connect Phantom or Solflare first.");
      return;
    }
    if (!mintInspection) {
      setActionError(
        tokenSource === "mint_new"
          ? "Mint your new Devnet SPL token first, or switch to 'Use an Existing SPL Mint'."
          : "Verify a valid standard SPL Token mint before creating a launch.",
      );
      return;
    }
    if (mintInspection.mint.address === SOLANA_DEVNET_USDC_MINT) {
      setActionError("Launch mint cannot be Devnet USDC.");
      return;
    }
    let saleSupplyBase: bigint;
    let maxBudgetBase: bigint;
    try {
      saleSupplyBase = parseDecimalToBaseUnits(saleSupplyInput, mintInspection.mint.decimals);
      if (saleSupplyBase <= 0n) throw new Error("Sale token supply must be greater than 0.");
      if (saleSupplyBase > mintInspection.ownerBalance) {
        throw new Error(
          "Sale supply exceeds your Devnet balance (" +
            formatBaseUnits(mintInspection.ownerBalance, mintInspection.mint.decimals) +
            " tokens).",
        );
      }
      maxBudgetBase = parseDecimalToBaseUnits(maxBidUsdcInput, SOLANA_DEVNET_USDC_DECIMALS);
      if (maxBudgetBase <= 0n) throw new Error("Per-wallet USDC bid cap must be greater than $0.");
      const atomicLockedBase = mintInspection.mint.supply - saleSupplyBase;
      if (atomicLockedBase <= 0n) {
        throw new Error(
          "Atomic fair launch requires locking non-auction supply (> 0 tokens) in the 365-day TreasuryVault PDA. Lower the auction supply below total mint supply.",
        );
      }
      const cliffDays = parseCliffDays(cliffDaysPreset);
      validateFairLaunchAllocation({
        auctionSupply: saleSupplyBase,
        liquidityReserve: 0n,
        lockedTreasury: atomicLockedBase,
        teamTgeUnlock: 0n,
        cliffSecs: cliffDays * 86_400n,
      });
    } catch (e) {
      setActionError(walletErrMessage(e));
      return;
    }

    const commitSec = parseDatetimeLocalSec(commitInput);
    const revealSec = parseDatetimeLocalSec(revealInput);
    if (!commitSec || !revealSec) {
      setActionError("Select valid commit and reveal deadlines.");
      return;
    }
    const deadlineCheck = validateDeadlines(
      BigInt(Math.floor(Date.now() / 1000)),
      commitSec,
      revealSec,
    );
    if (!deadlineCheck.ok) {
      setActionError(deadlineCheck.error);
      return;
    }

    const sellerLaunchAta =
      mintInspection.ownerAta ?? (await associatedTokenAddress(solanaAddress, mintInspection.mint.address));
    const needsInitialize = state.config === null;
    const auctionId = state.config ? state.config.nextId : 1n;

    const trimmedAgent = agentSpenderInput.trim();
    let lpReserveBase = 0n;
    let lpQuoteBps = 0;
    try {
      const trimmedLp = lpReserveInput.trim();
      if (trimmedLp.length > 0) {
        lpReserveBase = parseDecimalToBaseUnits(trimmedLp, mintInspection.mint.decimals);
        if (lpReserveBase < 0n) throw new Error("Auto-LP token reserve cannot be negative.");
      }
      if (lpReserveBase > 0n) {
        lpQuoteBps = Number(lpQuoteBpsInput.trim());
        if (!Number.isInteger(lpQuoteBps) || lpQuoteBps < 1 || lpQuoteBps > 10_000) {
          throw new Error("Auto-LP USDC share (bps) must be an integer between 1 and 10000.");
        }
      }
    } catch (e) {
      setActionError(walletErrMessage(e));
      return;
    }
    const lockedBase = mintInspection.mint.supply - saleSupplyBase - lpReserveBase;
    if (lockedBase <= 0n) {
      setActionError(
        "Auction supply + Auto-LP reserve must leave at least 1 base unit for the 365-day keyless TreasuryVault lock.",
      );
      return;
    }
    if (!trimmedAgent || !isNonZeroSolanaAddress(trimmedAgent)) {
      setActionError("Post-Lock Spending Wallet is required and must be a valid non-zero Base58 Solana address for atomic full-supply locking.");
      return;
    }
    if (!mintInspection.mint.mintAuthorityRevoked) {
      setActionError("On-chain fair launch requires mint authority to be revoked first.");
      return;
    }
    if (!mintInspection.mint.freezeAuthorityRevoked) {
      setActionError("On-chain fair launch requires freeze authority to be revoked first.");
      return;
    }
    if (mintInspection.ownerBalance < mintInspection.mint.supply) {
      setActionError(
        "Atomic full-supply locking requires your wallet to hold 100% of total mint supply (" +
          formatBaseUnits(mintInspection.mint.supply, mintInspection.mint.decimals) +
          " tokens) so 0% remains unlocked after launch.",
      );
      return;
    }
    let cliffDays: bigint;
    let epochCapBase: bigint;
    let minRaiseBase = 0n;
    try {
      cliffDays = parseCliffDays(cliffDaysPreset);
      epochCapBase = parseDecimalToBaseUnits(epochCapInput, mintInspection.mint.decimals);
      if (epochCapBase <= 0n) throw new Error("Fixed-epoch spend cap must be greater than 0.");
      const trimmedMinRaise = minRaiseUsdcInput.trim();
      if (trimmedMinRaise.length > 0) {
        minRaiseBase = parseDecimalToBaseUnits(trimmedMinRaise, SOLANA_DEVNET_USDC_DECIMALS);
        if (minRaiseBase < 0n) throw new Error("Minimum USDC raise floor cannot be negative.");
      }
      if (lpReserveBase > 0n) {
        if (minRaiseBase <= 0n || (minRaiseBase * BigInt(lpQuoteBps)) / 10_000n <= 0n) {
          throw new Error(
            "When Raydium Auto-LP Reserve is enabled, Minimum USDC Raise Floor must be > 0 and large enough that floor(minRaise * lpQuoteBps / 10000) > 0.",
          );
        }
      }
    } catch (e) {
      setActionError(walletErrMessage(e));
      return;
    }
    const nowUnix = BigInt(Math.floor(Date.now() / 1000));
    const treasuryLock: ReviewSummary["treasuryLock"] = {
      lockedAmountBase: lockedBase,
      lockedAmountFormatted: formatBaseUnits(lockedBase, mintInspection.mint.decimals),
      cliffTs: computeSubmissionCliffTs(cliffDays, nowUnix, null),
      cliffDays,
      agentSpender: trimmedAgent,
      epochDurationSecs: 86_400n,
      epochSpendCapBase: epochCapBase,
      epochSpendCapFormatted: formatBaseUnits(epochCapBase, mintInspection.mint.decimals),
    };

    setReviewSummary({
      auctionId,
      needsInitialize,
      launchMint: mintInspection.mint.address,
      mintDecimals: mintInspection.mint.decimals,
      saleSupplyBase,
      saleSupplyFormatted: formatBaseUnits(saleSupplyBase, mintInspection.mint.decimals),
      maxBudgetBase,
      maxBudgetFormatted: formatBaseUnits(maxBudgetBase, SOLANA_DEVNET_USDC_DECIMALS),
      minRaiseQuoteAmountBase: minRaiseBase,
      minRaiseQuoteAmountFormatted: formatBaseUnits(minRaiseBase, SOLANA_DEVNET_USDC_DECIMALS),
      commitDeadline: commitSec,
      revealDeadline: revealSec,
      sellerLaunchAta,
      treasuryLock,
      autoLp: lpReserveBase > 0n
        ? {
            lpReserveAmountBase: lpReserveBase,
            lpReserveAmountFormatted: formatBaseUnits(lpReserveBase, mintInspection.mint.decimals),
            lpQuoteBps,
          }
        : undefined,
    });
  }

  async function handleConfirmCreateLaunch() {
    if (!reviewSummary || !solanaAddress) return;
    setActionError(null);
    setBusyAction("create");
    try {
      setStatusMsg("Checking live Devnet program config status…");
      const liveConfig = await fetchLiveConfigPda(SOLANA_DEVNET_PROGRAM_ID);
      const liveNeedsInit = liveConfig === null;
      const liveAuctionId = liveConfig ? liveConfig.nextId : 1n;
      if (liveAuctionId !== reviewSummary.auctionId) {
        setReviewSummary(null);
        setStatusMsg(null);
        await refreshOnChain(true);
        setActionError(
          "Another Devnet launch was created while you were reviewing (next launch ID is now #" +
            liveAuctionId.toString() +
            "). Please review and confirm again.",
        );
        return;
      }

      if (!reviewSummary.treasuryLock) {
        setActionError("Atomic full-supply treasury lock configuration is required.");
        return;
      }
      const chainNowSec = await fetchDevnetClockUnixTs();
      const submissionCliffTs = computeSubmissionCliffTs(
        reviewSummary.treasuryLock.cliffDays,
        BigInt(Math.floor(Date.now() / 1000)),
        chainNowSec,
      );
      const ixs: SolanaInstruction[] = [buildSetComputeUnitLimitIx(300_000)];
      if (liveNeedsInit) {
        ixs.push(
          await buildInitializeIx({
            payer: solanaAddress,
            pauseAuthority: SOLANA_DEVNET_DEPLOYER,
          }),
        );
      }
      ixs.push(
        reviewSummary.autoLp
          ? await buildCreateFairLaunchAtomicWithLpIx({
              seller: solanaAddress,
              auctionId: liveAuctionId,
              launchMint: reviewSummary.launchMint,
              sellerLaunchAta: reviewSummary.sellerLaunchAta,
              saleSupply: reviewSummary.saleSupplyBase,
              maxBudget: reviewSummary.maxBudgetBase,
              commitDeadline: reviewSummary.commitDeadline,
              revealDeadline: reviewSummary.revealDeadline,
              lockedAmount: reviewSummary.treasuryLock.lockedAmountBase,
              cliffTs: submissionCliffTs,
              agentSpender: reviewSummary.treasuryLock.agentSpender,
              epochDurationSecs: reviewSummary.treasuryLock.epochDurationSecs,
              epochSpendCap: reviewSummary.treasuryLock.epochSpendCapBase,
              minRaiseQuoteAmount: reviewSummary.minRaiseQuoteAmountBase,
              lpReserveAmount: reviewSummary.autoLp.lpReserveAmountBase,
              lpQuoteBps: reviewSummary.autoLp.lpQuoteBps,
            })
          : await buildCreateFairLaunchAtomicIx({
              seller: solanaAddress,
              auctionId: liveAuctionId,
              launchMint: reviewSummary.launchMint,
              sellerLaunchAta: reviewSummary.sellerLaunchAta,
              saleSupply: reviewSummary.saleSupplyBase,
              maxBudget: reviewSummary.maxBudgetBase,
              commitDeadline: reviewSummary.commitDeadline,
              revealDeadline: reviewSummary.revealDeadline,
              lockedAmount: reviewSummary.treasuryLock.lockedAmountBase,
              cliffTs: submissionCliffTs,
              agentSpender: reviewSummary.treasuryLock.agentSpender,
              epochDurationSecs: reviewSummary.treasuryLock.epochDurationSecs,
              epochSpendCap: reviewSummary.treasuryLock.epochSpendCapBase,
              minRaiseQuoteAmount: reviewSummary.minRaiseQuoteAmountBase,
            }),
      );

      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: ixs,
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });

      const createdId = liveAuctionId.toString();
      setReviewSummary(null);
      setLastTx({ label: "Created Devnet Launch #" + createdId, sig, confirmed });
      setStatusMsg(null);
      setSelectedId(createdId);
      setMode("launches");
      await refreshOnChain();
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCommitBid() {
    if (!selectedAuction || !solanaAddress) {
      setActionError("Connect Phantom or Solflare first.");
      return;
    }
    const selfBidCheck = canWalletBidOnLaunch(solanaAddress, selectedAuction.creator);
    if (!selfBidCheck.allowed) {
      setActionError(selfBidCheck.reason ?? "Creator self-bidding is forbidden.");
      return;
    }
    setActionError(null);
    let bidPriceBase: bigint;
    try {
      bidPriceBase = parseDecimalToBaseUnits(bidPriceUsdc, SOLANA_DEVNET_USDC_DECIMALS);
      if (bidPriceBase <= 0n) throw new Error("Bid price must be greater than $0 USDC.");
      if (bidPriceBase > selectedAuction.maxBudget) {
        throw new Error(
          "Bid price cannot exceed this launch's per-wallet USDC cap ($" +
            formatBaseUnits(selectedAuction.maxBudget, SOLANA_DEVNET_USDC_DECIMALS) +
            " USDC).",
        );
      }
    } catch (e) {
      setActionError(walletErrMessage(e));
      return;
    }

    setBusyAction("commit");
    let launchPdaAddr: string | null = null;
    let broadcastSig: string | null = null;
    try {
      const [derivedLaunchPda] = await auctionPda(selectedAuction.id);
      launchPdaAddr = derivedLaunchPda;

      // Guard 1: never clobber an existing committed localStorage receipt
      const existingCommitted = loadBidReceipt(SOLANA_DEVNET_PROGRAM_ID, derivedLaunchPda, solanaAddress);
      if (existingCommitted) {
        setActiveReceipt(existingCommitted);
        throw new Error(
          "A committed sealed-bid receipt is already saved in this browser for this launch. Refusing to overwrite your salt.",
        );
      }

      // Guard 2: never silently overwrite an interrupted :pending receipt
      const existingPending = loadPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, derivedLaunchPda, solanaAddress);
      if (existingPending) {
        setPendingReceipt(existingPending);
        throw new Error(
          "A pending sealed-bid salt from an interrupted attempt exists for this launch. Download a backup or discard it below before starting a new commit.",
        );
      }

      // Guard 3: live on-chain bidPda check via Devnet RPC
      setStatusMsg("Checking on-chain bid status on Solana Devnet…");
      const alreadyOnChain = await fetchBidAccountExists(selectedAuction.id, solanaAddress);
      if (alreadyOnChain) {
        await refreshOnChain(true);
        throw new Error(
          "An on-chain Bid account already exists for your wallet on this launch. Refusing to generate a new salt.",
        );
      }

      setStatusMsg("Computing sealed BN254 Poseidon commitment locally in your browser…");
      const salt = generateCanonicalSalt();
      const commitment = await computeSolanaBidCommitment({
        auctionId: selectedAuction.id,
        bidder: solanaAddress,
        amount: bidPriceBase,
        salt,
      });
      const receipt: SealedBidReceipt = {
        version: 1,
        network: "solana:devnet",
        programId: SOLANA_DEVNET_PROGRAM_ID,
        auctionId: selectedAuction.id.toString(),
        launchPda: derivedLaunchPda,
        bidder: solanaAddress,
        bidderShort: solanaAddress.slice(0, 6),
        bidAmountBaseUnits: bidPriceBase.toString(),
        maxBudgetBaseUnits: selectedAuction.maxBudget.toString(),
        saltHex: bytesToHex(salt),
        commitmentHex: "0x" + bytesToHex(commitment),
        savedAt: new Date().toISOString(),
      };
      // Write pre-broadcast receipt to :pending key only
      savePendingBidReceipt(receipt);
      setPendingReceipt(receipt);

      const bidderUsdcAta = await associatedTokenAddress(solanaAddress, SOLANA_DEVNET_USDC_MINT);
      const ix = await buildCommitBidIx({
        bidder: solanaAddress,
        auctionId: selectedAuction.id,
        commitment,
        bidderUsdcAta,
      });

      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: [ix],
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
        onBroadcast: (sentSig) => {
          broadcastSig = sentSig;
          const promoted = promotePendingBidReceipt(
            SOLANA_DEVNET_PROGRAM_ID,
            derivedLaunchPda,
            solanaAddress,
            sentSig,
          );
          setActiveReceipt(promoted);
          setPendingReceipt(null);
        },
      });

      setLastTx({
        label: "Committed Sealed Bid on Launch #" + selectedAuction.id.toString(),
        sig,
        confirmed,
      });
      setStatusMsg(null);
      await refreshOnChain();
    } catch (e) {
      if (!broadcastSig && launchPdaAddr) {
        clearPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, solanaAddress);
        setPendingReceipt(null);
      }
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevealBid() {
    if (!selectedAuction || !solanaAddress) {
      setActionError("Connect Phantom or Solflare first.");
      return;
    }
    if (!activeReceipt) {
      setActionError("No local reveal receipt found for this launch. Import your JSON salt backup first.");
      return;
    }
    if (activeReceipt.bidder !== solanaAddress) {
      setActionError(receiptWalletMismatchMessage(activeReceipt.bidder, solanaAddress));
      return;
    }
    setActionError(null);
    setBusyAction("reveal");
    try {
      const salt = hexToBytes(activeReceipt.saltHex, 32);
      const amount = BigInt(activeReceipt.bidAmountBaseUnits);
      const ix = await buildRevealBidIx({
        bidder: solanaAddress,
        auctionId: selectedAuction.id,
        amount,
        salt,
      });
      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: [ix],
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });
      setLastTx({ label: "Revealed Bid on Launch #" + selectedAuction.id.toString(), sig, confirmed });
      setStatusMsg(null);
      await refreshOnChain();
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClearAuction() {
    if (!selectedAuction || !solanaAddress) {
      setActionError("Connect Phantom or Solflare first.");
      return;
    }
    setActionError(null);
    setBusyAction("clear");
    try {
      const ix = await buildClearAuctionIx({
        caller: solanaAddress,
        auctionId: selectedAuction.id,
        biddersInCommitOrder: selectedAuction.bidders,
      });
      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: [ix],
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });
      setLastTx({ label: "Cleared Launch #" + selectedAuction.id.toString(), sig, confirmed });
      setStatusMsg(null);
      await refreshOnChain();
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleEmergencyCancel() {
    if (!selectedAuction || !solanaAddress) return;
    setActionError(null);
    setBusyAction("cancel");
    try {
      const ix = await buildEmergencyCancelIx({
        caller: solanaAddress,
        auctionId: selectedAuction.id,
      });
      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: [ix],
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });
      setLastTx({ label: "Cancelled Launch #" + selectedAuction.id.toString(), sig, confirmed });
      setStatusMsg(null);
      await refreshOnChain();
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleBidderSettleAndClaim() {
    if (!selectedAuction || !solanaAddress || !selectedBid) return;
    setActionError(null);
    setBusyAction("claim_bidder");
    try {
      const ixs: SolanaInstruction[] = [];
      const usdcAta = await associatedTokenAddress(solanaAddress, SOLANA_DEVNET_USDC_MINT);
      const launchAta = await associatedTokenAddress(solanaAddress, selectedAuction.launchMint);

      const expectedUsdc =
        selectedAuction.status === "cancelled"
          ? selectedBid.escrowed
          : selectedBid.escrowed - selectedBid.payment;
      const expectedLaunch =
        selectedAuction.status === "cancelled" ? 0n : selectedBid.allocation;

      const existingUsdcCredit = selectedCredits.find((c) => c.mint === SOLANA_DEVNET_USDC_MINT)?.amount ?? 0n;
      const existingLaunchCredit = selectedCredits.find((c) => c.mint === selectedAuction.launchMint)?.amount ?? 0n;

      const claimUsdcAmt = selectedBid.settled ? existingUsdcCredit : expectedUsdc;
      const claimLaunchAmt = selectedBid.settled ? existingLaunchCredit : expectedLaunch;

      if (!selectedBid.settled) {
        ixs.push(
          await buildSettleBidIx({
            bidder: solanaAddress,
            auctionId: selectedAuction.id,
            launchMint: selectedAuction.launchMint,
          }),
        );
      }
      if (claimLaunchAmt > 0n) {
        ixs.push(
          buildCreateAtaIdempotentIx({
            payer: solanaAddress,
            owner: solanaAddress,
            mint: selectedAuction.launchMint,
            ata: launchAta,
          }),
        );
        ixs.push(
          await buildClaimIx({
            owner: solanaAddress,
            auctionId: selectedAuction.id,
            mint: selectedAuction.launchMint,
            destinationAta: launchAta,
          }),
        );
      }
      if (claimUsdcAmt > 0n) {
        ixs.push(
          buildCreateAtaIdempotentIx({
            payer: solanaAddress,
            owner: solanaAddress,
            mint: SOLANA_DEVNET_USDC_MINT,
            ata: usdcAta,
          }),
        );
        ixs.push(
          await buildClaimIx({
            owner: solanaAddress,
            auctionId: selectedAuction.id,
            mint: SOLANA_DEVNET_USDC_MINT,
            destinationAta: usdcAta,
          }),
        );
      }
      if (ixs.length === 0) {
        setActionError("Nothing remaining to settle or claim for your wallet on this launch.");
        setBusyAction(null);
        return;
      }

      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: ixs,
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });
      setLastTx({ label: "Claimed Proceeds on Launch #" + selectedAuction.id.toString(), sig, confirmed });
      setStatusMsg(null);
      await refreshOnChain();
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCreatorSettleAndClaim() {
    if (!selectedAuction || !solanaAddress) return;
    setActionError(null);
    setBusyAction("claim_creator");
    try {
      const ixs: SolanaInstruction[] = [];
      const usdcAta = await associatedTokenAddress(solanaAddress, SOLANA_DEVNET_USDC_MINT);
      const launchAta = await associatedTokenAddress(solanaAddress, selectedAuction.launchMint);

      const expectedUsdc = selectedAuction.status === "cancelled" ? 0n : selectedAuction.raised;
      const expectedLaunch =
        selectedAuction.status === "cancelled"
          ? selectedAuction.saleSupply
          : selectedAuction.saleSupply - selectedAuction.sold;

      const existingUsdcCredit = selectedCredits.find((c) => c.mint === SOLANA_DEVNET_USDC_MINT)?.amount ?? 0n;
      const existingLaunchCredit = selectedCredits.find((c) => c.mint === selectedAuction.launchMint)?.amount ?? 0n;

      const claimUsdcAmt = selectedAuction.creatorSettled ? existingUsdcCredit : expectedUsdc;
      const claimLaunchAmt = selectedAuction.creatorSettled ? existingLaunchCredit : expectedLaunch;

      if (!selectedAuction.creatorSettled) {
        ixs.push(
          await buildSettleCreatorIx({
            creator: solanaAddress,
            auctionId: selectedAuction.id,
            launchMint: selectedAuction.launchMint,
          }),
        );
      }
      if (claimUsdcAmt > 0n) {
        ixs.push(
          buildCreateAtaIdempotentIx({
            payer: solanaAddress,
            owner: solanaAddress,
            mint: SOLANA_DEVNET_USDC_MINT,
            ata: usdcAta,
          }),
        );
        ixs.push(
          await buildClaimIx({
            owner: solanaAddress,
            auctionId: selectedAuction.id,
            mint: SOLANA_DEVNET_USDC_MINT,
            destinationAta: usdcAta,
          }),
        );
      }
      if (claimLaunchAmt > 0n) {
        ixs.push(
          buildCreateAtaIdempotentIx({
            payer: solanaAddress,
            owner: solanaAddress,
            mint: selectedAuction.launchMint,
            ata: launchAta,
          }),
        );
        ixs.push(
          await buildClaimIx({
            owner: solanaAddress,
            auctionId: selectedAuction.id,
            mint: selectedAuction.launchMint,
            destinationAta: launchAta,
          }),
        );
      }
      if (ixs.length === 0) {
        setActionError("Nothing remaining for the creator to settle or claim on this launch.");
        setBusyAction(null);
        return;
      }

      const { signature: sig, confirmed } = await signAndSendDevnetTx({
        instructions: ixs,
        signerPubkey: solanaAddress,
        preferredWallet: solanaWallet,
        onStatus: setStatusMsg,
      });
      setLastTx({ label: "Claimed Creator Proceeds on Launch #" + selectedAuction.id.toString(), sig, confirmed });
      setStatusMsg(null);
      await refreshOnChain();
    } catch (e) {
      setActionError(walletErrMessage(e));
      setStatusMsg(null);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleImportReceipt(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !selectedAuction || !solanaAddress) return;
    setActionError(null);
    try {
      const text = await file.text();
      const verified = await parseAndVerifyReceiptJson(text, {
        programId: SOLANA_DEVNET_PROGRAM_ID,
        auctionId: selectedAuction.id,
        launchPda: selectedAuction.address,
        bidder: solanaAddress,
      });
      saveBidReceipt(verified, undefined, { overwrite: true });
      setActiveReceipt(verified);
    } catch (err) {
      setActionError(walletErrMessage(err));
    }
  }

  const bidPreview = useMemo(() => {
    if (!selectedAuction) return null;
    try {
      const priceBase = parseDecimalToBaseUnits(bidPriceUsdc, SOLANA_DEVNET_USDC_DECIMALS);
      if (priceBase <= 0n || priceBase > selectedAuction.maxBudget) return null;
      const demandBase = selectedAuction.maxBudget / priceBase;
      return { priceBase, demandBase };
    } catch {
      return null;
    }
  }, [bidPriceUsdc, selectedAuction]);

  const selectedPhase: LaunchPhase | null = selectedAuction
    ? deriveLaunchPhase(
        selectedAuction.status,
        selectedAuction.commitDeadline,
        selectedAuction.revealDeadline,
        nowSec,
      )
    : null;

  const selectedMintDecimals = selectedAuction
    ? (mintDecimalsMap[selectedAuction.launchMint] ?? tokenMeta[selectedAuction.launchMint]?.decimals ?? 6)
    : 6;

  return (
    <section className="card" aria-label="Solana Devnet Sealed-Bid Launchpad">
      <div className="card-head">
        <h2>Sealed-Bid Launches</h2>
        <span className="badge best">Solana Devnet</span>
      </div>

      <p className="muted small">
        Live non-custodial SPL-USDC uniform-clearing launchpad on{" "}
        <strong>Solana Devnet</strong> (Program{" "}
        <CopyAddress
          address={SOLANA_DEVNET_PROGRAM_ID}
          label="CiphDocks Program ID"
          href={devnetAddressExplorerUrl(SOLANA_DEVNET_PROGRAM_ID)}
        />
        ). Plaintext bids and salts stay strictly inside your browser until reveal.
      </p>

      {chain !== "solana" && (
        <div className="notice warn">
          <span>
            Live on-chain launches run on <strong>Solana Devnet</strong>.{" "}
          </span>
          {onSelectChain && (
            <button
              type="button"
              className="btn subtle"
              style={{ marginLeft: 8 }}
              onClick={() => onSelectChain("solana")}
            >
              Switch Active Chain to Solana
            </button>
          )}
        </div>
      )}

      <div className="quote-box" style={{ display: "grid", gap: 8 }}>
        <div className="row between wrap gap">
          <div className="small">
            <strong>Devnet Faucets:</strong>{" "}
            <a href="https://faucet.solana.com/" target="_blank" rel="noopener noreferrer">
              Solana Devnet SOL
            </a>{" "}
            ·{" "}
            <a href="https://faucet.circle.com/" target="_blank" rel="noopener noreferrer">
              Circle Devnet USDC
            </a>
          </div>
          <div className="row gap">
            <button
              type="button"
              className="btn subtle"
              disabled={loadingState}
              onClick={() => void refreshOnChain(true)}
            >
              {loadingState ? "Refreshing…" : "Refresh Devnet"}
            </button>
          </div>
        </div>

        {!solanaAddress ? (
          <div className="row between wrap gap">
            <span className="muted small">Connect Phantom or Solflare (set to Devnet) to sign transactions:</span>
            <div className="row gap">
              <button
                type="button"
                className="btn primary"
                disabled={wallets.busy === "solana"}
                onClick={() => void wallets.connectSolana("Phantom")}
              >
                Connect Phantom
              </button>
              <button
                type="button"
                className="btn"
                disabled={wallets.busy === "solana"}
                onClick={() => void wallets.connectSolana("Solflare")}
              >
                Connect Solflare
              </button>
            </div>
          </div>
        ) : (
          <div className="row between wrap gap small">
            <span>
              Connected ({solanaWallet ?? "Solana"}):{" "}
              <a
                href={devnetAddressExplorerUrl(solanaAddress)}
                target="_blank"
                rel="noopener noreferrer"
                className="mono"
              >
                {shortAddr(solanaAddress)}
              </a>
            </span>
            <span className="muted">Standard SPL Token only (Token-2022 rejected)</span>
          </div>
        )}
      </div>

      <div className="segmented" role="tablist" aria-label="Launchpad mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "launches"}
          className={mode === "launches" ? "active" : ""}
          onClick={() => {
            setMode("launches");
            setActionError(null);
          }}
        >
          Live Devnet Launches ({state.auctions.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "create"}
          className={mode === "create" ? "active" : ""}
          onClick={() => {
            setMode("create");
            setActionError(null);
          }}
        >
          Create Launch (Devnet)
        </button>
      </div>

      {statusMsg && <p className="notice">{statusMsg}</p>}
      {stateError && (
        <p className={showingStaleState ? "notice" : "notice danger"} role={showingStaleState ? "status" : "alert"}>
          {stateError}
        </p>
      )}
      {actionError && (
        <p className="notice danger" role="alert">
          {actionError}
        </p>
      )}
      {lastTx && (
        <p className={lastTx.confirmed ? "notice ok" : "notice warn"} role={lastTx.confirmed ? undefined : "alert"}>
          <strong>{lastTx.label}:</strong>{" "}
          {lastTx.confirmed
            ? "Confirmed on Solana Devnet. "
            : "Submitted to Solana Devnet, but not yet confirmed within 45s — check Explorer before retrying. "}
          <a
            href={devnetTxExplorerUrl(lastTx.sig)}
            target="_blank"
            rel="noopener noreferrer"
            className="mono"
          >
            View on Solana Explorer ({shortAddr(lastTx.sig)})
          </a>
        </p>
      )}

      {mode === "create" && (
        <div className="ux-form">
          <div className="ux-form-step"><span>1</span><div><h3>Step 1: Prepare your token</h3><p>Create a new Devnet token or use one you already hold.</p></div></div>
          <div className="segmented" role="group" aria-label="Token source">
            <button
              type="button"
              className={tokenSource === "mint_new" ? "active" : ""}
              onClick={() => {
                setTokenSource("mint_new");
                setMintError(null);
              }}
            >
              Mint a New SPL Token
            </button>
            <button
              type="button"
              className={tokenSource === "existing" ? "active" : ""}
              onClick={() => {
                setTokenSource("existing");
                setMintError(null);
              }}
            >
              Use an Existing SPL Mint
            </button>
          </div>

          {tokenSource === "mint_new" ? (
            <div className="quote-box" style={{ display: "grid", gap: 10 }}>
              <div className="grid-2">
                <label className="field">
                  <span>Token Name</span>
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="e.g. CiphTest Token"
                  />
                  <small className="ux-help">A display name saved in this browser to help you recognize your token.</small>
                </label>
                <label className="field">
                  <span>Symbol</span>
                  <input
                    type="text"
                    value={newSymbol}
                    onChange={(e) => setNewSymbol(e.target.value)}
                    placeholder="e.g. CTEST"
                  />
                  <small className="ux-help">A short ticker for this token, such as CTEST.</small>
                </label>
              </div>
              <div className="grid-2">
                <label className="field">
                  <span>Decimals (0–9)</span>
                  <input
                    type="number"
                    min={0}
                    max={9}
                    value={newDecimals}
                    onChange={(e) => setNewDecimals(e.target.value)}
                  />
                  <small className="ux-help">How finely the token can be divided; 6 decimals matches USDC.</small>
                </label>
                <label className="field">
                  <span>Total Supply</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={newSupply}
                    onChange={(e) => setNewSupply(e.target.value)}
                  />
                  <small className="ux-help">The fixed number of tokens to create; minting pre-fills the recommended split.</small>
                </label>
              </div>
              <label className="row gap small" style={{ cursor: "pointer", alignItems: "center" }}>
                <input
                  type="checkbox"
                  checked={revokeMintAuthority}
                  onChange={(e) => setRevokeMintAuthority(e.target.checked)}
                />
                <span>Revoke mint authority (fixed supply — prevents post-launch dilution)</span>
              </label>
              <button
                type="button"
                className="btn primary"
                disabled={busyAction !== null || !solanaAddress}
                onClick={() => void handleMintNewToken()}
              >
                {busyAction === "mint"
                  ? "Minting Standard SPL Token…"
                  : "Mint Standard SPL Token on Devnet"}
              </button>
              {mintTxSig && mintInspection && (
                <p className="notice ok small">
                  Minted{" "}
                  <a
                    href={devnetAddressExplorerUrl(mintInspection.mint.address)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono"
                  >
                    {shortAddr(mintInspection.mint.address)}
                  </a>{" "}
                  ·{" "}
                  <a href={devnetTxExplorerUrl(mintTxSig)} target="_blank" rel="noopener noreferrer">
                    Mint Tx
                  </a>
                </p>
              )}
            </div>
          ) : (
            <div className="quote-box" style={{ display: "grid", gap: 8 }}>
              <label className="field">
                <span>Existing Token Address (Devnet)</span>
                <div className="row gap">
                  <input
                    type="text"
                    className="mono"
                    value={mintInput}
                    onChange={(e) => setMintInput(e.target.value)}
                    placeholder="Paste classic SPL Token mint (Tokenkeg…)"
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={inspectingMint || !mintInput.trim()}
                    onClick={() => void inspectMintAddress(mintInput)}
                  >
                    {inspectingMint ? "Checking…" : "Verify Mint"}
                  </button>
                </div>
                <small className="ux-help">Paste the mint address of a standard SPL token whose entire supply you hold.</small>
              </label>
            </div>
          )}

          {mintError && (
            <p className="notice danger" role="alert">
              {mintError}
            </p>
          )}

          {mintInspection && (
            <div className="notice ok small" style={{ display: "grid", gap: 6 }}>
              <div className="row between wrap gap">
                <span>
                  <strong>Verified Standard SPL Mint:</strong>{" "}
                  <span className="mono">{shortAddr(mintInspection.mint.address)}</span> · Decimals:{" "}
                  <strong>{mintInspection.mint.decimals}</strong> · Balance:{" "}
                  <strong>
                    {formatBaseUnits(mintInspection.ownerBalance, mintInspection.mint.decimals)}
                  </strong>{" "}
                  tokens
                </span>
                <span className={mintInspection.mint.mintAuthorityRevoked ? "badge ok" : "badge warn"}>
                  {mintInspection.mint.mintAuthorityRevoked
                    ? "Mint authority revoked"
                    : "Mint authority active"}
                </span>
              </div>
            </div>
          )}

          <div className="ux-form-step"><span>2</span><div><h3>Step 2: Split your tokens and set auction rules</h3><p>The public auction, liquidity reserve, and team lock together account for the entire supply.</p></div></div>
          <div className="row wrap gap">
            <button type="button" className="preset-chip" onClick={() => {
              try {
                const decimals = mintInspection?.mint.decimals ?? Number(newDecimals);
                const total = mintInspection ? mintInspection.mint.supply : parseDecimalToBaseUnits(newSupply, decimals);
                if (total <= 0n) throw new Error("Total supply must be greater than zero.");
                applyRecommendedSplit(total, decimals, true);
                setActionError(null);
              } catch (e) {
                setActionError(walletErrMessage(e));
              }
            }}>Use recommended 60% / 20% / 20% split</button>
          </div>
          <div className="grid-2">
            <label className="field">
              <span>Public Auction Share</span>
              <input
                type="text"
                inputMode="decimal"
                value={saleSupplyInput}
                onChange={(e) => setSaleSupplyInput(e.target.value)}
              />
              <small className="ux-help">Number of tokens offered to public bidders; at least 20% of the total supply.</small>
            </label>
            <label className="field">
              <span>Maximum Bid per Wallet (USDC)</span>
              <input
                type="text"
                inputMode="decimal"
                value={maxBidUsdcInput}
                onChange={(e) => setMaxBidUsdcInput(e.target.value)}
              />
              <small className="ux-help">Each bidder deposits this amount; unused USDC is refunded after the auction.</small>
            </label>
          </div>

          <label className="field">
            <span>Minimum Raise Goal (USDC)</span>
            <input
              type="text"
              inputMode="decimal"
              value={minRaiseUsdcInput}
              onChange={(e) => setMinRaiseUsdcInput(e.target.value)}
              placeholder="0"
            />
            <small className="ux-help">If the auction raises less, every bidder gets a full refund; required for auto-liquidity.</small>
          </label>

          <div className="grid-2">
            <label className="field">
              <span>Auto-Liquidity Reserve</span>
              <input
                type="text"
                inputMode="decimal"
                value={lpReserveInput}
                onChange={(e) => setLpReserveInput(e.target.value)}
                placeholder="0"
              />
              <small className="ux-help">Tokens reserved for the Raydium liquidity pool; enter 0 to skip automatic liquidity.</small>
            </label>
            <label className="field">
              <span>Liquidity USDC Share (%)</span>
              <input
                type="number"
                min={0.01}
                max={100}
                step={0.01}
                value={lpQuotePercentInput}
                onChange={(e) => {
                  const value = e.target.value;
                  setLpQuotePercentInput(value);
                  try {
                    // Percent with up to two decimals converts exactly to basis points.
                    setLpQuoteBpsInput(parseDecimalToBaseUnits(value, 2).toString());
                  } catch {
                    setLpQuoteBpsInput("");
                  }
                }}
                disabled={lpReserveInput.trim() === "" || lpReserveInput.trim() === "0"}
              />
              <small className="ux-help">Percentage of raised USDC paired into liquidity; the rest goes to you.</small>
            </label>
          </div>

          <div className="quote-box" style={{ display: "grid", gap: 8 }}>
            <div className="row between wrap gap">
              <strong>Team 1-Year Lock</strong>
              <span className="badge ok">0% unlocked for the creator</span>
            </div>
            <div className="grid-2">
              <label className="field">
                <span>Creator Tokens at Launch</span>
                <input type="text" value="0 at launch (100% non-auction supply locked atomically)" disabled />
                <small className="ux-help">You receive no unlocked tokens at launch; unsold auction tokens are returned at settlement.</small>
              </label>
              <label className="field">
                <span>Team 1-Year Lock (tokens)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={
                    mintInspection && createAllocationPreview.ok
                      ? formatBaseUnits(createAllocationPreview.lockedTreasury, mintInspection.mint.decimals)
                      : lockedTreasuryInput
                  }
                  disabled={Boolean(mintInspection)}
                  onChange={(e) => setLockedTreasuryInput(e.target.value)}
                />
                <small className="ux-help">Calculated automatically: total supply minus the public auction and liquidity reserve.</small>
              </label>
            </div>
            <div className="grid-2">
              <label className="field">
                <span>Team 1-Year Lock (days)</span>
                <input
                  type="number"
                  min={365}
                  value={cliffDaysPreset}
                  onChange={(e) => setCliffDaysPreset(e.target.value)}
                />
                <small className="ux-help">Team tokens cannot be withdrawn before this period ends; minimum 365 days.</small>
              </label>
              <label className="field">
                <span>Post-Lock Spending Wallet</span>
                <input
                  type="text"
                  className="mono"
                  value={agentSpenderInput}
                  onChange={(e) => setAgentSpenderInput(e.target.value)}
                  placeholder="Standard 32-byte Solana Pubkey"
                />
                <small className="ux-help">Required wallet address that can spend up to {epochCapInput} tokens per day after the lock ends.</small>
              </label>
            </div>
            <div className="row wrap gap">
              <span className="muted small">Team lock presets:</span>
              <button type="button" className="preset-chip" onClick={() => setCliffDaysPreset("365")}>
                1-Year Hard Cliff (365d)
              </button>
              <button type="button" className="preset-chip" onClick={() => setCliffDaysPreset("730")}>
                2-Year Cliff (730d)
              </button>
              <button type="button" className="preset-chip" onClick={() => setEpochCapInput("5000")}>
                5,000 / 24h cap
              </button>
            </div>
            {createAllocationPreview.ok ? (
              <div className="notice ok small">
                <strong>Your Token Split:</strong>{" "}
                Public Auction <strong>{(Number(createAllocationPreview.alloc.auctionBps) / 100).toFixed(1)}%</strong> (min {Number(FAIR_LAUNCH_MIN_AUCTION_BPS) / 100}% Day-1) ·{" "}
                Auto-Liquidity Reserve <strong>{(Number(createAllocationPreview.alloc.liquidityBps) / 100).toFixed(1)}%</strong> ·{" "}
                Team 1-Year Lock <strong>{(Number(createAllocationPreview.alloc.lockedTreasuryBps) / 100).toFixed(1)}%</strong> ({createAllocationPreview.cliffDays.toString()}d hard cliff, {ONE_YEAR_CLIFF_SECS === createAllocationPreview.cliffDays * 86_400n ? "1-year preset" : "custom cliff"}) ·{" "}
                Creator unlock at launch: <strong>0%</strong>
              </div>
            ) : (
              <div className="notice danger small" role="alert">
                {createAllocationPreview.error}
              </div>
            )}
          </div>

          <PresetRow
            label="Quick USDC bid cap"
            options={[
              { label: "$10", value: "10" },
              { label: "$50", value: "50" },
              { label: "$250", value: "250" },
              { label: "$1,000", value: "1000" },
            ]}
            current={maxBidUsdcInput}
            onPick={setMaxBidUsdcInput}
          />

          <div className="ux-form-step"><span>3</span><div><h3>Step 3: Set the schedule and review</h3><p>Give buyers time to bid and reveal, then review everything before signing.</p></div></div>
          <div className="grid-2">
            <label className="field">
              <span>Bidding Closes</span>
              <input
                type="datetime-local"
                value={commitInput}
                onChange={(e) => setCommitInput(e.target.value)}
              />
              {parseDatetimeLocalSec(commitInput) && (
                <span className="muted small">
                  {formatDualTime(parseDatetimeLocalSec(commitInput)!)}
                </span>
              )}
              <small className="ux-help">Buyers can submit hidden bids until this time, shown in your local time zone.</small>
            </label>
            <label className="field">
              <span>Reveal Closes</span>
              <input
                type="datetime-local"
                value={revealInput}
                onChange={(e) => setRevealInput(e.target.value)}
              />
              {parseDatetimeLocalSec(revealInput) && (
                <span className="muted small">
                  {formatDualTime(parseDatetimeLocalSec(revealInput)!)}
                </span>
              )}
              <small className="ux-help">Buyers must reveal their bids before this time; the auction can then settle.</small>
            </label>
          </div>
          {parseDatetimeLocalSec(commitInput) && parseDatetimeLocalSec(revealInput) && (
            <p className="notice small">
              {formatRevealWindowLabel(parseDatetimeLocalSec(commitInput)!, parseDatetimeLocalSec(revealInput)!)}
              {" "}The default Devnet reveal window is {DEFAULT_DEVNET_REVEAL_MINUTES - DEFAULT_DEVNET_COMMIT_MINUTES} minutes so mobile wallets have time to switch accounts.
            </p>
          )}

          <div className="row wrap gap">
            <span className="muted small">Quick Devnet windows:</span>
            <button type="button" className="preset-chip" onClick={() => applyDeadlinePreset(10, 40)}>
              +10m bid / +30m reveal
            </button>
            <button type="button" className="preset-chip" onClick={() => applyDeadlinePreset(60, 120)}>
              +1h / +2h
            </button>
            <button type="button" className="preset-chip" onClick={() => applyDeadlinePreset(1440, 2880)}>
              +24h / +48h
            </button>
          </div>

          <button
            type="button"
            className="btn primary"
            disabled={busyAction !== null || !solanaAddress || !mintInspection}
            onClick={() => void handleOpenReviewModal()}
          >
            Review &amp; Create Devnet Launch
          </button>
        </div>
      )}

      {mode === "launches" && (
        <div className="ux-form">
          <ol className="ux-bid-steps" aria-label="How to bid">
            <li><strong>Step 1: Commit</strong><span>Choose an auction, place a hidden bid, and save your receipt.</span></li>
            <li><strong>Step 2: Reveal</strong><span>Return after bidding closes to reveal your bid.</span></li>
            <li><strong>Step 3: Claim</strong><span>Collect your tokens and any USDC refund after settlement.</span></li>
          </ol>
          {state.auctions.length === 0 ? (
            <div className="quote-box" style={{ display: "grid", gap: 10 }}>
              <strong>No Solana Devnet launches on-chain yet.</strong>
              <p className="muted small">
                {state.config === null
                  ? "The Devnet program config PDA will be initialized automatically with your first launch."
                  : "Program config is live (next launch ID #" + state.config.nextId.toString() + ")."}
              </p>
              <button type="button" className="btn primary" onClick={() => setMode("create")}>
                Create First Devnet Launch
              </button>
            </div>
          ) : (
            <div className="list" role="list">
              {state.auctions.map((a) => {
                const phase = deriveLaunchPhase(a.status, a.commitDeadline, a.revealDeadline, nowSec);
                const meta = tokenMeta[a.launchMint];
                const mintInfo = mintInfoMap[a.launchMint];
                const dec = mintInfo?.decimals ?? mintDecimalsMap[a.launchMint] ?? meta?.decimals ?? 6;
                const isSelected = selectedAuction?.id === a.id;
                return (
                  <button
                    key={a.id.toString()}
                    type="button"
                    className={"list-row" + (isSelected ? " selected" : "")}
                    onClick={() => {
                      setSelectedId(a.id.toString());
                      setActionError(null);
                    }}
                  >
                    <div>
                      <strong>
                        Launch #{a.id.toString()}{" "}
                        {meta ? "· " + meta.name + " (" + meta.symbol + ")" : "· " + shortAddr(a.launchMint)}
                      </strong>
                      <div className="muted small">
                        Supply: {formatBaseUnits(a.saleSupply, dec)} · Cap: {"$" + formatBaseUnits(a.maxBudget, SOLANA_DEVNET_USDC_DECIMALS)} USDC ·{" "}
                        {a.bidderCount}/{MAX_BIDDERS} bidders
                      </div>
                    </div>
                    <div style={{ textAlign: "right", display: "grid", gap: 4, justifyItems: "end" }}>
                      <span className="badge">{phaseLabel(phase)}</span>
                      {mintInfo && (
                        <span className={mintInfo.mintAuthorityRevoked ? "badge ok" : "badge warn"}>
                          {mintInfo.mintAuthorityRevoked ? "Mint authority revoked" : "Mint authority active"}
                        </span>
                      )}
                      <div className="muted small">SOLANA DEVNET</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {selectedAuction && selectedPhase && (
            <div className="quote-box" style={{ display: "grid", gap: 10 }}>
              <div className="row between wrap gap">
                <strong>Launch #{selectedAuction.id.toString()} Details</strong>
                <span className="badge">
                  {selectedAuction.status === "cancelled" && selectedAuction.clearingDone && selectedAuction.minRaiseQuoteAmount > 0n
                    ? "Below Min Raise Floor · 100% Refunds"
                    : phaseLabel(selectedPhase)}
                </span>
              </div>

              {selectedAuction.minRaiseQuoteAmount > 0n && (
                <div className={selectedAuction.status === "cancelled" && selectedAuction.clearingDone ? "notice warn small" : "notice small"}>
                  <strong>On-Chain Min USDC Raise Floor:</strong>{" "}
                  {"$" + formatBaseUnits(selectedAuction.minRaiseQuoteAmount, SOLANA_DEVNET_USDC_DECIMALS)} USDC
                  {selectedAuction.status === "cancelled" && selectedAuction.clearingDone
                    ? " — Graduation floor was not met. Creator USDC settlement is blocked on-chain (0 USDC); every bidder is entitled to a 100% permissionless USDC refund."
                    : selectedAuction.status === "cleared"
                      ? " — Graduation floor met on-chain."
                      : " — If total cleared USDC finishes below this floor, creator settlement is blocked and bidders receive 100% permissionless USDC refunds."}
                </div>
              )}

              {(() => {
                const tv = state.treasuries.find((t) => t.auctionId === selectedAuction.id);
                if (!tv) return null;
                const meta = tokenMeta[selectedAuction.launchMint];
                return (
                  <TreasuryCliffBadge
                    treasuryPda={tv.address}
                    cliffTs={tv.cliffTs}
                    lockedAmount={tv.lockedAmount}
                    totalSpent={tv.totalSpent}
                    decimals={selectedMintDecimals}
                    symbol={meta?.symbol ?? "tokens"}
                  />
                );
              })()}

              {(() => {
                const lp = state.lpReserves.find((r) => r.auctionId === selectedAuction.id);
                if (!lp) return null;
                const meta = tokenMeta[selectedAuction.launchMint];
                const sym = meta?.symbol ?? "tokens";
                const earmarkedUsdc = lp.seeded
                  ? lp.usdcSeeded
                  : computeLpUsdcAmount(selectedAuction.raised, lp.lpQuoteBps);
                const statusLabel = lp.seeded
                  ? "Seeded on Raydium CPMM (LP Locked Forever)"
                  : lp.reclaimed
                    ? "LP Reclaimed"
                    : selectedAuction.status === "cancelled"
                      ? "Cancelled — LP Reclaimable"
                      : "Armed — Permissionless Single-Tx Raydium CPMM Seeder";
                return (
                  <div className="quote-box small" style={{ display: "grid", gap: 6 }}>
                    <div className="row between wrap gap">
                      <strong>Raydium CPMM Auto-LP Reserve (Read-Only On-Chain Proof)</strong>
                      <span className={lp.seeded ? "badge ok" : "badge"}>{statusLabel}</span>
                    </div>
                    <div>
                      LP Token Reserve: <strong>{formatBaseUnits(lp.lpTokenAmount, selectedMintDecimals)} {sym}</strong> ·
                      USDC LP Share: <strong>{(lp.lpQuoteBps / 100).toFixed(2)}%</strong>
                      {earmarkedUsdc > 0n ? (
                        <> · {lp.seeded ? "Seeded USDC" : "Earmarked USDC"}: <strong>${formatBaseUnits(earmarkedUsdc, SOLANA_DEVNET_USDC_DECIMALS)} USDC</strong></>
                      ) : null}
                    </div>
                    <div className="mono">
                      LpReserve PDA:{" "}
                      <CopyAddress
                        address={lp.address}
                        label="LP Reserve PDA"
                        href={devnetAddressExplorerUrl(lp.address)}
                      />
                      {lp.seeded && lp.poolState !== ZERO_PUBKEY_BASE58 ? (
                        <>
                          {" "}· Raydium Pool:{" "}
                          <a href={devnetAddressExplorerUrl(lp.poolState)} target="_blank" rel="noopener noreferrer">
                            {shortAddr(lp.poolState)}
                          </a>
                        </>
                      ) : null}
                      {" "}· Pinned CPMM: {shortAddr(RAYDIUM_CPMM_DEVNET_PROGRAM_ID)}
                    </div>
                  </div>
                );
              })()}

              <div className="small" style={{ display: "grid", gap: 4 }}>
                <div>
                  Launch PDA:{" "}
                  <CopyAddress
                    address={selectedAuction.address}
                    label="Launch PDA"
                    href={devnetAddressExplorerUrl(selectedAuction.address)}
                  />{" "}
                  · Mint:{" "}
                  <CopyAddress
                    address={selectedAuction.launchMint}
                    label="Launch mint"
                    href={devnetAddressExplorerUrl(selectedAuction.launchMint)}
                  />
                </div>
                <div>
                  Creator Wallet:{" "}
                  <a
                    href={devnetAddressExplorerUrl(selectedAuction.creator)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono"
                  >
                    {shortAddr(selectedAuction.creator)}
                  </a>{" "}
                  · Escrow Supply:{" "}
                  <strong>{formatBaseUnits(selectedAuction.saleSupply, selectedMintDecimals)}</strong> ·
                  Per-Wallet Escrow Cap:{" "}
                  <strong>
                    {"$" + formatBaseUnits(selectedAuction.maxBudget, SOLANA_DEVNET_USDC_DECIMALS)} USDC
                  </strong>
                  {selectedMintInfo && (
                    <>
                      {" "}·{" "}
                      <span className={selectedMintInfo.mintAuthorityRevoked ? "badge ok" : "badge warn"}>
                        {selectedMintInfo.mintAuthorityRevoked
                          ? "Mint authority revoked"
                          : "Mint authority active"}
                      </span>
                    </>
                  )}
                </div>
                <div className="quote-box small" style={{ display: "grid", gap: 6, marginTop: 4 }}>
                  <div className="row between wrap gap">
                    <strong>Transparent Pre-Auction Allocation &amp; Public Wallet Disclosure</strong>
                    {(() => {
                      const st = describeTreasuryStatus(selectedTreasury, nowSec);
                      return <span className={"badge " + st.badgeTone}>{st.badgeLabel}</span>;
                    })()}
                  </div>
                  {(() => {
                    const lp = state.lpReserves.find((r) => r.auctionId === selectedAuction.id);
                    const lockedAmt = selectedTreasury?.lockedAmount ?? 0n;
                    const lpAmt = lp?.lpTokenAmount ?? 0n;
                    const split = computeLaunchAllocationDisplay({
                      auctionEscrow: selectedAuction.saleSupply,
                      lpReserve: lpAmt,
                      lockedTreasury: lockedAmt,
                      mintSupply: selectedMintInfo?.supply ?? null,
                    });
                    return (
                      <div style={{ display: "grid", gap: 4 }}>
                        <div>
                          Total mint supply: <strong>{formatBaseUnits(split.totalMintSupply, selectedMintDecimals)}</strong> ({split.totalPct}) ·{" "}
                          Auction Escrow: <strong>{formatBaseUnits(split.auctionEscrow, selectedMintDecimals)}</strong> ({split.auctionPct}) ·{" "}
                          Raydium Auto-LP Reserve: <strong>{formatBaseUnits(split.lpReserve, selectedMintDecimals)}</strong> ({split.lpPct}) ·{" "}
                          Locked Treasury: <strong>{formatBaseUnits(split.lockedTreasury, selectedMintDecimals)}</strong> ({split.treasuryPct})
                        </div>
                        <div className="muted">
                          Creator:{" "}
                          <a href={devnetAddressExplorerUrl(selectedAuction.creator)} target="_blank" rel="noopener noreferrer" className="mono">
                            {shortAddr(selectedAuction.creator)}
                          </a>
                          {derivedTreasuryPda && (
                            <>
                              {" "}· Locked Treasury PDA:{" "}
                              <CopyAddress
                                address={derivedTreasuryPda}
                                label="Treasury PDA"
                                href={devnetAddressExplorerUrl(derivedTreasuryPda)}
                              />
                            </>
                          )}
                          {selectedTreasury ? (
                            <>
                              {" "}· Post-Lock Spending Wallet:{" "}
                              <a href={devnetAddressExplorerUrl(selectedTreasury.agentSpender)} target="_blank" rel="noopener noreferrer" className="mono">
                                {shortAddr(selectedTreasury.agentSpender)}
                              </a>{" "}
                              (Cliff: {formatDualTime(selectedTreasury.cliffTs)} · Fixed-epoch cap:{" "}
                              {formatBaseUnits(selectedTreasury.epochSpendCap, selectedMintDecimals)} /{" "}
                              {(selectedTreasury.epochDurationSecs / 3600n).toString()}h)
                            </>
                          ) : (
                            " · " + describeTreasuryStatus(null, nowSec).summary
                          )}
                        </div>
                      </div>
                    );
                  })()}
                </div>
                <div className="muted">
                  Commit ends: {formatDualTime(selectedAuction.commitDeadline)} · Reveal ends:{" "}
                  {formatDualTime(selectedAuction.revealDeadline)}
                </div>
                <div className="notice small">
                  {formatRevealWindowLabel(selectedAuction.commitDeadline, selectedAuction.revealDeadline)}
                </div>
                {selectedAuction.status === "cleared" && (
                  <div className="notice ok small">
                    Cleared at{" "}
                    <strong>
                      {"$" + formatClearingPriceUsdc(selectedAuction.clearingPrice, selectedMintInfo?.decimals ?? 6)} USDC / token
                    </strong>{" "}
                    · Sold: <strong>{formatBaseUnits(selectedAuction.sold, selectedMintDecimals)}</strong>{" "}
                    · Raised:{" "}
                    <strong>
                      {"$" + formatBaseUnits(selectedAuction.raised, SOLANA_DEVNET_USDC_DECIMALS)} USDC
                    </strong>
                  </div>
                )}
              </div>

              {selectedPhase === "commit_open" && (
                <div style={{ display: "grid", gap: 8 }}>
                  {selectedBid ? (
                    <div className="notice ok small">
                      You have committed on-chain (escrowed {"$" + formatBaseUnits(selectedBid.escrowed, SOLANA_DEVNET_USDC_DECIMALS)} USDC).
                      Wait until the commit deadline passes to reveal your sealed bid.
                    </div>
                  ) : solanaAddress && !creatorBidGuard.allowed ? (
                    <div className="notice warn small" role="alert">
                      <strong>Creator self-bid blocked:</strong> {creatorBidGuard.reason} Switch to a separate bidder wallet before computing a local commitment.
                    </div>
                  ) : (
                    <>
                      <label className="field">
                        <span>
                          Your Sealed Bid (USDC · max {"$" + formatBaseUnits(selectedAuction.maxBudget, SOLANA_DEVNET_USDC_DECIMALS)} USDC)
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={bidPriceUsdc}
                          onChange={(e) => setBidPriceUsdc(e.target.value)}
                        />
                        <small className="ux-help">Enter the total USDC you want to spend; everyone pays the same final price per token.</small>
                      </label>
                      <PresetRow
                        label="Quick bid presets"
                        options={[
                          { label: "$10", value: "10" },
                          { label: "$25", value: "25" },
                          { label: "$100", value: "100" },
                          { label: "$500", value: "500" },
                        ]}
                        current={bidPriceUsdc}
                        onPick={setBidPriceUsdc}
                      />
                      <div className="notice small" aria-live="polite">
                        <strong>Exact amount that will be hashed:</strong>{" "}
                        {hashedBidSummary(
                          bidPriceUsdc,
                          (() => {
                            try {
                              return parseDecimalToBaseUnits(bidPriceUsdc, SOLANA_DEVNET_USDC_DECIMALS).toString();
                            } catch {
                              return null;
                            }
                          })(),
                        )}
                      </div>
                      {bidPreview && (
                        <div className="muted small">
                          Escrowed at commit: {"$" + formatBaseUnits(selectedAuction.maxBudget, SOLANA_DEVNET_USDC_DECIMALS)} Devnet
                          USDC (uniform escrow hides your bid) · Implied demand:{" "}
                          <strong>{bidPreview.demandBase.toString()}</strong> base token units. Excess
                          USDC is automatically refunded after clearing.
                        </div>
                      )}
                      <button
                        type="button"
                        className="btn primary"
                        disabled={busyAction !== null || !solanaAddress}
                        onClick={() => void handleCommitBid()}
                      >
                        {busyAction === "commit"
                          ? "Signing Sealed Commit…"
                          : "Sign & Commit Sealed Bid (Devnet)"}
                      </button>
                    </>
                  )}
                </div>
              )}

              {pendingReceipt && solanaAddress && selectedAuction && (
                <div className="notice warn small" style={{ display: "grid", gap: 6 }}>
                  <div>
                    <strong>Pending salt receipt from an interrupted commit</strong> (commitment{" "}
                    <span className="mono">{pendingReceipt.commitmentHex.slice(0, 12)}…</span>). Download a backup if your wallet may have submitted the transaction, or discard it to commit again.
                  </div>
                  <div className="row gap">
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() =>
                        triggerJsonDownload(
                          saltBackupFilename(pendingReceipt.auctionId, pendingReceipt.bidder),
                          exportReceiptJson(pendingReceipt),
                        )
                      }
                    >
                      Download Pending Salt (.json)
                    </button>
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() => {
                        clearPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, selectedAuction.address, solanaAddress);
                        setPendingReceipt(null);
                      }}
                    >
                      Discard Pending
                    </button>
                  </div>
                </div>
              )}

              {(selectedPhase === "commit_open" || selectedPhase === "reveal_open") && solanaAddress && (
                <div className="row between wrap gap small">
                  <div>
                    {activeReceipt ? (
                      <span className="muted">
                        Local salt receipt saved (commitment{" "}
                        <span className="mono">{activeReceipt.commitmentHex.slice(0, 12)}…</span>)
                      </span>
                    ) : (
                      <span className="muted">No local salt receipt in this browser.</span>
                    )}
                  </div>
                  <div className="row gap">
                    {activeReceipt && (
                      <button
                        type="button"
                        className="btn subtle"
                        onClick={() =>
                          triggerJsonDownload(
                            saltBackupFilename(activeReceipt.auctionId, activeReceipt.bidder),
                            exportReceiptJson(activeReceipt),
                          )
                        }
                      >
                        Download Salt Backup (.json)
                      </button>
                    )}
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="application/json,.json"
                      style={{ display: "none" }}
                      onChange={(e) => void handleImportReceipt(e)}
                    />
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      Import Salt Backup (.json)
                    </button>
                  </div>
                </div>
              )}

              {selectedPhase === "reveal_open" && (
                <div style={{ display: "grid", gap: 8 }}>
                  {!selectedBid ? (
                    <p className="muted small">
                      Your connected wallet did not commit during the commit window.
                    </p>
                  ) : selectedBid.revealed ? (
                    <p className="notice ok small">
                      Bid revealed on-chain ({"$" + formatBaseUnits(selectedBid.amount, SOLANA_DEVNET_USDC_DECIMALS)} USDC / base
                      unit). Wait for the reveal deadline to clear the auction.
                    </p>
                  ) : (
                    <>
                      {activeReceipt &&
                        activeReceipt.commitmentHex.toLowerCase() !==
                          selectedBid.commitment.toLowerCase() && (
                          <p className="notice danger small">
                            Saved receipt commitment does not match your on-chain Bid account. Import
                            the matching JSON salt backup.
                          </p>
                        )}
                      <button
                        type="button"
                        className="btn primary"
                        disabled={
                          busyAction !== null ||
                          !solanaAddress ||
                          !activeReceipt ||
                          activeReceipt.commitmentHex.toLowerCase() !==
                            selectedBid.commitment.toLowerCase()
                        }
                        onClick={() => void handleRevealBid()}
                      >
                        {busyAction === "reveal"
                          ? "Submitting Reveal…"
                          : "Sign & Reveal Sealed Bid (Devnet)"}
                      </button>
                    </>
                  )}
                </div>
              )}

              {selectedPhase === "ready_to_clear" && (
                <div className="row wrap gap">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busyAction !== null || !solanaAddress}
                    onClick={() => void handleClearAuction()}
                  >
                    {busyAction === "clear"
                      ? "Clearing Auction…"
                      : "Clear Auction at Uniform Price (Devnet)"}
                  </button>
                  {nowSec >= selectedAuction.cancelAfter && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busyAction !== null || !solanaAddress}
                      onClick={() => void handleEmergencyCancel()}
                    >
                      Emergency Cancel
                    </button>
                  )}
                </div>
              )}

              {(selectedPhase === "cleared" || selectedPhase === "cancelled") && (
                <div style={{ display: "grid", gap: 8 }}>
                  {selectedBid && (
                    <div className="row between wrap gap">
                      <div className="small">
                        <strong>Your Bid Outcome:</strong> Allocation{" "}
                        {formatBaseUnits(selectedBid.allocation, selectedMintDecimals)} tokens · USDC
                        Refund{" "}
                        {"$" + formatBaseUnits(
                          selectedAuction.status === "cancelled"
                            ? selectedBid.escrowed
                            : selectedBid.escrowed - selectedBid.payment,
                          SOLANA_DEVNET_USDC_DECIMALS,
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn primary"
                        disabled={busyAction !== null || !solanaAddress}
                        onClick={() => void handleBidderSettleAndClaim()}
                      >
                        {busyAction === "claim_bidder"
                          ? "Claiming…"
                          : "Settle & Claim Tokens / USDC Refund"}
                      </button>
                    </div>
                  )}

                  {solanaAddress && selectedAuction.creator === solanaAddress && (
                    <div className="row between wrap gap">
                      <div className="small">
                        <strong>Creator Settlement:</strong> Raised{" "}
                        {"$" + formatBaseUnits(selectedAuction.raised, SOLANA_DEVNET_USDC_DECIMALS)} USDC ·
                        Unsold{" "}
                        {formatBaseUnits(
                          selectedAuction.status === "cancelled"
                            ? selectedAuction.saleSupply
                            : selectedAuction.saleSupply - selectedAuction.sold,
                          selectedMintDecimals,
                        )}{" "}
                        tokens
                      </div>
                      <button
                        type="button"
                        className="btn"
                        disabled={busyAction !== null}
                        onClick={() => void handleCreatorSettleAndClaim()}
                      >
                        {busyAction === "claim_creator"
                          ? "Claiming…"
                          : "Settle & Claim Creator Proceeds"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {reviewSummary && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Review Devnet Launch Transaction">
          <div className="modal-card" style={{ display: "grid", gap: 12 }}>
            <div className="row between">
              <h3>Review Launch Escrow Transaction</h3>
              <span className="badge best">Solana Devnet</span>
            </div>
            <div className="small" style={{ display: "grid", gap: 6 }}>
              <div>
                <strong>Program ID:</strong>{" "}
                <span className="mono">{SOLANA_DEVNET_PROGRAM_ID}</span>
              </div>
              <div>
                <strong>Launch ID:</strong> #{reviewSummary.auctionId.toString()}
              </div>
              <div>
                <strong>SPL Token Mint:</strong>{" "}
                <span className="mono">{reviewSummary.launchMint}</span> (decimals:{" "}
                {reviewSummary.mintDecimals})
              </div>
              <div>
                <strong>Public Auction Share:</strong> {reviewSummary.saleSupplyFormatted} tokens (
                <span className="mono">{reviewSummary.saleSupplyBase.toString()}</span> base units)
              </div>
              <div>
                <strong>Per-Wallet USDC Bid Cap:</strong> {"$" + reviewSummary.maxBudgetFormatted} Devnet
                USDC (<span className="mono">{reviewSummary.maxBudgetBase.toString()}</span> micro-USDC)
              </div>
              <div>
                <strong>Minimum Raise Goal (USDC):</strong>{" "}
                {reviewSummary.minRaiseQuoteAmountBase > 0n
                  ? "$" + reviewSummary.minRaiseQuoteAmountFormatted + " Devnet USDC (below floor => 100% permissionless bidder refunds, 0 creator USDC)"
                  : "None ($0 — always clears)"}
              </div>
              <div>
                <strong>Bidding Closes:</strong> {formatDualTime(reviewSummary.commitDeadline)}
              </div>
              <div>
                <strong>Reveal Closes:</strong> {formatDualTime(reviewSummary.revealDeadline)}
              </div>
              {reviewSummary.autoLp && (
                <>
                  <div><strong>Auto-Liquidity Reserve:</strong> {reviewSummary.autoLp.lpReserveAmountFormatted} tokens</div>
                  <div><strong>Liquidity USDC Share (%):</strong> {reviewSummary.autoLp.lpQuoteBps / 100}%</div>
                </>
              )}
              {reviewSummary.treasuryLock && (
                <>
                  <div><strong>Team 1-Year Lock:</strong> {reviewSummary.treasuryLock.lockedAmountFormatted} tokens for {reviewSummary.treasuryLock.cliffDays.toString()} days</div>
                  <div><strong>Post-Lock Spending Wallet:</strong> <span className="mono">{reviewSummary.treasuryLock.agentSpender}</span></div>
                </>
              )}
              <div>
                {formatRevealWindowLabel(reviewSummary.commitDeadline, reviewSummary.revealDeadline)}
              </div>
              {reviewSummary.needsInitialize && (
                <p className="notice warn small">
                  The Devnet program Config PDA is not initialized yet. This transaction will
                  automatically prepend <code>Initialize</code> (preserving deployer{" "}
                  <span className="mono">{shortAddr(SOLANA_DEVNET_DEPLOYER)}</span> as pause
                  authority) before creating Launch #1.
                </p>
              )}
            </div>
            <div className="row between gap">
              <button
                type="button"
                className="btn subtle"
                disabled={busyAction !== null}
                onClick={() => setReviewSummary(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busyAction !== null}
                onClick={() => void handleConfirmCreateLaunch()}
              >
                {busyAction === "create"
                  ? "Signing & Confirming…"
                  : "Confirm & Sign in Wallet"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
