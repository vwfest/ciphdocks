import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { ChainId } from "../dex/quotes";
import type { useWallets } from "./WalletBar";
import { PresetRow } from "./Presets";
import {
  MAX_BIDDERS,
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
  buildCreateForwardLaunchIx,
  buildEmergencyCancelIx,
  buildInitializeIx,
  buildInitializeMint2Ix,
  buildMintToIx,
  buildRevealBidIx,
  buildRevokeMintAuthorityIx,
  buildSettleBidIx,
  buildSettleCreatorIx,
  bytesToHex,
  computeSolanaBidCommitment,
  createWithSeedAddress,
  deriveLaunchPhase,
  devnetAddressExplorerUrl,
  devnetTxExplorerUrl,
  fetchBidAccountExists,
  fetchDevnetProgramState,
  fetchLiveConfigPda,
  fetchSplMintAndBalance,
  formatBaseUnits,
  generateCanonicalSalt,
  getMinimumRentForMint,
  hexToBytes,
  isValidSolanaAddress,
  parseDecimalToBaseUnits,
  signAndSendDevnetTx,
  validateDeadlines,
  type DevnetProgramState,
  type LaunchPhase,
  type MintInspection,
  type OnChainAuction,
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
  return msg.slice(0, 320);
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
  commitDeadline: bigint;
  revealDeadline: bigint;
  sellerLaunchAta: string;
}

export function ForwardLaunchPanel({
  chain,
  onSelectChain,
  wallets,
}: {
  chain: ChainId;
  onSelectChain?: (next: ChainId) => void;
  wallets: WalletsHook;
}) {
  const solanaAddress = wallets.state.solana.address;
  const solanaWallet = wallets.state.solana.wallet;

  const [mode, setMode] = useState<PanelMode>("launches");
  const [state, setState] = useState<DevnetProgramState>({
    config: null,
    auctions: [],
    bids: [],
    credits: [],
  });
  const [loadingState, setLoadingState] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tokenMeta, setTokenMeta] = useState<Record<string, LocalTokenMeta>>(() => loadTokenMetaMap());
  const [mintDecimalsMap, setMintDecimalsMap] = useState<Record<string, number>>({});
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

  const [saleSupplyInput, setSaleSupplyInput] = useState("100000");
  const [maxBidUsdcInput, setMaxBidUsdcInput] = useState("50");
  const [commitInput, setCommitInput] = useState(() =>
    toDatetimeLocalValue(Math.floor(Date.now() / 1000) + 15 * 60),
  );
  const [revealInput, setRevealInput] = useState(() =>
    toDatetimeLocalValue(Math.floor(Date.now() / 1000) + 30 * 60),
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

  const refreshOnChain = useCallback(async () => {
    setLoadingState(true);
    setStateError(null);
    try {
      const next = await fetchDevnetProgramState(SOLANA_DEVNET_PROGRAM_ID);
      setState(next);
      if (next.auctions.length > 0) {
        setSelectedId((prev) =>
          prev && next.auctions.some((a) => a.id.toString() === prev)
            ? prev
            : next.auctions[0].id.toString(),
        );
      }
      const uniqueMints = Array.from(new Set(next.auctions.map((a) => a.launchMint)));
      for (const m of uniqueMints) {
        if (mintDecimalsMap[m] === undefined) {
          fetchSplMintAndBalance(m, null)
            .then((info) => {
              setMintDecimalsMap((prev) => ({ ...prev, [m]: info.mint.decimals }));
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      setStateError(walletErrMessage(e));
    } finally {
      setLoadingState(false);
    }
  }, [mintDecimalsMap]);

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
      setSaleSupplyInput(newSupply.trim());
      setMintInspection({
        mint: {
          address: mintAddress,
          owner: SPL_TOKEN_PROGRAM_ID,
          decimals: dec,
          supply: totalSupplyBase,
          isInitialized: true,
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

    setReviewSummary({
      auctionId,
      needsInitialize,
      launchMint: mintInspection.mint.address,
      mintDecimals: mintInspection.mint.decimals,
      saleSupplyBase,
      saleSupplyFormatted: formatBaseUnits(saleSupplyBase, mintInspection.mint.decimals),
      maxBudgetBase,
      maxBudgetFormatted: formatBaseUnits(maxBudgetBase, SOLANA_DEVNET_USDC_DECIMALS),
      commitDeadline: commitSec,
      revealDeadline: revealSec,
      sellerLaunchAta,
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
        await refreshOnChain();
        setActionError(
          "Another Devnet launch was created while you were reviewing (next launch ID is now #" +
            liveAuctionId.toString() +
            "). Please review and confirm again.",
        );
        return;
      }

      const ixs: SolanaInstruction[] = [];
      if (liveNeedsInit) {
        ixs.push(
          await buildInitializeIx({
            payer: solanaAddress,
            pauseAuthority: SOLANA_DEVNET_DEPLOYER,
          }),
        );
      }
      ixs.push(
        await buildCreateForwardLaunchIx({
          seller: solanaAddress,
          auctionId: liveAuctionId,
          launchMint: reviewSummary.launchMint,
          sellerLaunchAta: reviewSummary.sellerLaunchAta,
          saleSupply: reviewSummary.saleSupplyBase,
          maxBudget: reviewSummary.maxBudgetBase,
          commitDeadline: reviewSummary.commitDeadline,
          revealDeadline: reviewSummary.revealDeadline,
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
        await refreshOnChain();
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
        <a
          href={devnetAddressExplorerUrl(SOLANA_DEVNET_PROGRAM_ID)}
          target="_blank"
          rel="noreferrer"
          className="mono"
        >
          {shortAddr(SOLANA_DEVNET_PROGRAM_ID)}
        </a>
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
            <a href="https://faucet.solana.com/" target="_blank" rel="noreferrer">
              Solana Devnet SOL
            </a>{" "}
            ·{" "}
            <a href="https://faucet.circle.com/" target="_blank" rel="noreferrer">
              Circle Devnet USDC
            </a>
          </div>
          <div className="row gap">
            <button
              type="button"
              className="btn subtle"
              disabled={loadingState}
              onClick={() => void refreshOnChain()}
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
                rel="noreferrer"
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
        <p className="notice danger" role="alert">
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
            rel="noreferrer"
            className="mono"
          >
            View on Solana Explorer ({shortAddr(lastTx.sig)})
          </a>
        </p>
      )}

      {mode === "create" && (
        <div style={{ display: "grid", gap: 12 }}>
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
                  <span>Token Name (local label)</span>
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="e.g. CiphTest Token"
                  />
                </label>
                <label className="field">
                  <span>Symbol</span>
                  <input
                    type="text"
                    value={newSymbol}
                    onChange={(e) => setNewSymbol(e.target.value)}
                    placeholder="e.g. CTEST"
                  />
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
                </label>
                <label className="field">
                  <span>Total Supply to Mint</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={newSupply}
                    onChange={(e) => setNewSupply(e.target.value)}
                  />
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
                    rel="noreferrer"
                    className="mono"
                  >
                    {shortAddr(mintInspection.mint.address)}
                  </a>{" "}
                  ·{" "}
                  <a href={devnetTxExplorerUrl(mintTxSig)} target="_blank" rel="noreferrer">
                    Mint Tx
                  </a>
                </p>
              )}
            </div>
          ) : (
            <div className="quote-box" style={{ display: "grid", gap: 8 }}>
              <label className="field">
                <span>Existing Solana Devnet SPL Mint Address</span>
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
              </label>
            </div>
          )}

          {mintError && (
            <p className="notice danger" role="alert">
              {mintError}
            </p>
          )}

          {mintInspection && (
            <div className="notice ok small">
              <strong>Verified Standard SPL Mint:</strong>{" "}
              <span className="mono">{shortAddr(mintInspection.mint.address)}</span> · Decimals:{" "}
              <strong>{mintInspection.mint.decimals}</strong> · Your Devnet Balance:{" "}
              <strong>
                {formatBaseUnits(mintInspection.ownerBalance, mintInspection.mint.decimals)}
              </strong>{" "}
              tokens
            </div>
          )}

          <div className="grid-2">
            <label className="field">
              <span>Sale Token Supply to Escrow</span>
              <input
                type="text"
                inputMode="decimal"
                value={saleSupplyInput}
                onChange={(e) => setSaleSupplyInput(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Per-Wallet USDC Bid Cap (Devnet USDC)</span>
              <input
                type="text"
                inputMode="decimal"
                value={maxBidUsdcInput}
                onChange={(e) => setMaxBidUsdcInput(e.target.value)}
              />
            </label>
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

          <div className="grid-2">
            <label className="field">
              <span>Commit Phase Deadline</span>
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
            </label>
            <label className="field">
              <span>Reveal Phase Deadline</span>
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
            </label>
          </div>

          <div className="row wrap gap">
            <span className="muted small">Quick Devnet windows:</span>
            <button type="button" className="preset-chip" onClick={() => applyDeadlinePreset(10, 20)}>
              +10m / +20m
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
        <div style={{ display: "grid", gap: 12 }}>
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
                const dec = mintDecimalsMap[a.launchMint] ?? meta?.decimals ?? 6;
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
                    <div style={{ textAlign: "right" }}>
                      <span className="badge">{phaseLabel(phase)}</span>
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
                <span className="badge">{phaseLabel(selectedPhase)}</span>
              </div>

              <div className="small" style={{ display: "grid", gap: 4 }}>
                <div>
                  Launch PDA:{" "}
                  <a
                    href={devnetAddressExplorerUrl(selectedAuction.address)}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                  >
                    {shortAddr(selectedAuction.address)}
                  </a>{" "}
                  · Mint:{" "}
                  <a
                    href={devnetAddressExplorerUrl(selectedAuction.launchMint)}
                    target="_blank"
                    rel="noreferrer"
                    className="mono"
                  >
                    {shortAddr(selectedAuction.launchMint)}
                  </a>
                </div>
                <div>
                  Creator:{" "}
                  <span className="mono">{shortAddr(selectedAuction.creator)}</span> · Escrow Supply:{" "}
                  <strong>{formatBaseUnits(selectedAuction.saleSupply, selectedMintDecimals)}</strong> ·
                  Per-Wallet Escrow Cap:{" "}
                  <strong>
                    {"$" + formatBaseUnits(selectedAuction.maxBudget, SOLANA_DEVNET_USDC_DECIMALS)} USDC
                  </strong>
                </div>
                <div className="muted">
                  Commit ends: {formatDualTime(selectedAuction.commitDeadline)} · Reveal ends:{" "}
                  {formatDualTime(selectedAuction.revealDeadline)}
                </div>
                {selectedAuction.status === "cleared" && (
                  <div className="notice ok small">
                    Cleared at{" "}
                    <strong>
                      {"$" + formatBaseUnits(selectedAuction.clearingPrice, SOLANA_DEVNET_USDC_DECIMALS)} USDC / base unit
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
                  ) : (
                    <>
                      <label className="field">
                        <span>
                          Sealed Bid Price (USDC per base token unit · max {"$" + formatBaseUnits(selectedAuction.maxBudget, SOLANA_DEVNET_USDC_DECIMALS)} USDC)
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={bidPriceUsdc}
                          onChange={(e) => setBidPriceUsdc(e.target.value)}
                        />
                      </label>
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
                          "ciphdocks-devnet-launch-" + pendingReceipt.auctionId + "-pending-receipt.json",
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
                            "ciphdocks-devnet-launch-" + activeReceipt.auctionId + "-receipt.json",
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
                <strong>Escrow Deposit:</strong> {reviewSummary.saleSupplyFormatted} tokens (
                <span className="mono">{reviewSummary.saleSupplyBase.toString()}</span> base units)
              </div>
              <div>
                <strong>Per-Wallet USDC Bid Cap:</strong> {"$" + reviewSummary.maxBudgetFormatted} Devnet
                USDC (<span className="mono">{reviewSummary.maxBudgetBase.toString()}</span> micro-USDC)
              </div>
              <div>
                <strong>Commit Deadline:</strong> {formatDualTime(reviewSummary.commitDeadline)}
              </div>
              <div>
                <strong>Reveal Deadline:</strong> {formatDualTime(reviewSummary.revealDeadline)}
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
