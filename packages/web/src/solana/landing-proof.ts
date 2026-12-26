import {
  SOLANA_DEVNET_PROGRAM_ID,
  SOLANA_DEVNET_RPC,
  SPL_TOKEN_PROGRAM_ID,
  decodeAuction,
  decodeConfig,
  decodeSplMint,
  decodeTreasuryVault,
  formatBaseUnits,
  fromBase64,
} from "../solana/devnet.ts";

export const LANDING_PROGRAM_ID = SOLANA_DEVNET_PROGRAM_ID;
export const LANDING_MINT = "4VFnxjVZvoyczXABXTWw3TXEXsqRDWiutudZimAQW9hV";
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";

export const PROOF_ACCOUNTS = [
  {
    id: "program",
    label: "CiphDocks Program",
    address: LANDING_PROGRAM_ID,
    owner: LOADER,
    description: "Native Rust SBF auction and treasury program",
  },
  {
    id: "config",
    label: "Config PDA",
    address: "3kFt3EvKk3Pnnh4GtbJ5q9HYEFtGDwyp9pVvh49BTFHE",
    owner: LANDING_PROGRAM_ID,
    description: "Program configuration and USDC mint",
  },
  {
    id: "auction",
    label: "Auction #3 PDA",
    address: "EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s",
    owner: LANDING_PROGRAM_ID,
    description: "Sealed-bid launch and uniform clearing",
  },
  {
    id: "treasury",
    label: "TreasuryVault #3 PDA",
    address: "9qtdXU8YLmEiLoUyte7LeWKLUBFttCBk2QemawcdEnY9",
    owner: LANDING_PROGRAM_ID,
    description: "Locked treasury with agent spending caps",
  },
] as const;

export function solscanAccount(address: string): string {
  return "https://solscan.io/account/" + address + "?cluster=devnet";
}

export interface AccountProof {
  status: "verified" | "mismatch" | "missing";
  bytes: number | null;
  ownerMatches: boolean;
  detail: string;
}

export interface LandingProof {
  slot: number;
  accounts: AccountProof[];
  mint: {
    supply: string;
    auctionPercent: string | null;
    mintRevoked: boolean;
    freezeRevoked: boolean;
  } | null;
}

interface RpcAccount {
  data?: [string, string];
  owner?: string;
  executable?: boolean;
  space?: number;
}

function accountBytes(account: RpcAccount): Uint8Array {
  if (!account.data || account.data[1] !== "base64" || typeof account.data[0] !== "string") {
    throw new Error("Invalid account data.");
  }
  return fromBase64(account.data[0]);
}

export async function fetchLandingProof(signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<LandingProof> {
  const response = await fetcher(SOLANA_DEVNET_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [
        [...PROOF_ACCOUNTS.map((a) => a.address), LANDING_MINT],
        { encoding: "base64", commitment: "confirmed" },
      ],
    }),
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error("Solana Devnet RPC returned HTTP " + response.status);
  const json = await response.json();
  const result = json?.result;
  if (
    json?.error ||
    !result ||
    !Array.isArray(result.value) ||
    result.value.length !== PROOF_ACCOUNTS.length + 1 ||
    typeof result.context?.slot !== "number"
  ) {
    throw new Error("Solana Devnet RPC returned an invalid response.");
  }

  const values: (RpcAccount | null)[] = result.value;
  const accounts: AccountProof[] = PROOF_ACCOUNTS.map((target, i) => {
    const account = values[i];
    if (!account) {
      return { status: "missing", bytes: null, ownerMatches: false, detail: "Account not found on Devnet." };
    }
    const ownerMatches = account.owner === target.owner;
    let bytes: number | null = typeof account.space === "number" ? account.space : null;
    try {
      const data = accountBytes(account);
      bytes = data.length;
      if (!ownerMatches) {
        return { status: "mismatch", bytes, ownerMatches, detail: "Account owner does not match the expected program." };
      }
      let detail: string;
      if (target.id === "program") {
        if (account.executable !== true) throw new Error("Program is not executable.");
        detail = "Executable program · BPF Upgradeable Loader";
      } else if (target.id === "config") {
        const config = decodeConfig(data);
        if (config.chainId !== 900n) throw new Error("Unexpected chain.");
        detail = config.pausedNew ? "New launches paused" : "Accepting new launches · Circle Devnet USDC";
      } else if (target.id === "auction") {
        const auction = decodeAuction(data, target.address);
        if (auction.id !== 3n || auction.kind !== "forward_launch") throw new Error("Unexpected auction.");
        const status = auction.status === "cleared" ? "Cleared" : auction.status === "open" ? "Open" : "Cancelled";
        detail = status + " · " + auction.bidderCount + (auction.bidderCount === 1 ? " bidder" : " bidders");
      } else {
        const treasury = decodeTreasuryVault(data, target.address);
        const days = Math.floor(Number(treasury.cliffTs - treasury.createdAt) / 86400);
        detail = days + "-day cliff · " + formatBaseUnits(treasury.lockedAmount, 6) + " tokens locked";
      }
      return { status: "verified", bytes, ownerMatches, detail };
    } catch {
      return { status: "mismatch", bytes, ownerMatches, detail: "Account data could not be verified." };
    }
  });

  let mint: LandingProof["mint"] = null;
  try {
    const raw = values[PROOF_ACCOUNTS.length];
    if (raw?.owner === SPL_TOKEN_PROGRAM_ID) {
      const data = accountBytes(raw);
      const decoded = decodeSplMint(data, raw.owner, LANDING_MINT);
      const freezeOption = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(46, true);
      let auctionPercent: string | null = null;
      if (accounts[2].status === "verified" && decoded.supply > 0n) {
        const auction = decodeAuction(accountBytes(values[2]!));
        if (auction.launchMint === LANDING_MINT) {
          const bps = (auction.saleSupply * 10000n) / decoded.supply;
          auctionPercent = (Number(bps) / 100).toLocaleString("en-US") + "%";
        }
      }
      mint = {
        supply: formatBaseUnits(decoded.supply, decoded.decimals),
        auctionPercent,
        mintRevoked: decoded.mintAuthorityRevoked,
        freezeRevoked: freezeOption === 0,
      };
    }
  } catch {
    mint = null;
  }

  return { slot: result.context.slot, accounts, mint };
}
