/**
 * Pure UI helpers for Solana Devnet launch allocation, salt backups, and
 * reveal-window labels. These functions never touch program bytecode.
 */

export interface LaunchAllocationInput {
  auctionEscrow: bigint;
  lpReserve: bigint;
  lockedTreasury: bigint;
  mintSupply?: bigint | null;
}

export interface LaunchAllocationDisplay {
  totalMintSupply: bigint;
  auctionEscrow: bigint;
  lpReserve: bigint;
  lockedTreasury: bigint;
  auctionPct: string;
  lpPct: string;
  treasuryPct: string;
  totalPct: string;
}

function formatPct(part: bigint, denom: bigint): string {
  if (denom <= 0n) return "0.0%";
  return ((Number((part * 10_000n) / denom) / 100).toFixed(1)) + "%";
}

/**
 * Pre-auction allocation percentages must divide by total mint supply
 * (escrow + LP reserve + locked treasury), never by auction escrow alone.
 * Launch #5 CTEST: 600,000 / 200,000 / 200,000 of 1,000,000 = 60.0% / 20.0% / 20.0%.
 */
export function computeLaunchAllocationDisplay(input: LaunchAllocationInput): LaunchAllocationDisplay {
  const auctionEscrow = input.auctionEscrow < 0n ? 0n : input.auctionEscrow;
  const lpReserve = input.lpReserve < 0n ? 0n : input.lpReserve;
  const lockedTreasury = input.lockedTreasury < 0n ? 0n : input.lockedTreasury;
  const summed = auctionEscrow + lpReserve + lockedTreasury;
  const mintSupply = input.mintSupply && input.mintSupply > 0n ? input.mintSupply : 0n;
  const totalMintSupply = mintSupply > 0n ? mintSupply : summed;
  return {
    totalMintSupply,
    auctionEscrow,
    lpReserve,
    lockedTreasury,
    auctionPct: formatPct(auctionEscrow, totalMintSupply),
    lpPct: formatPct(lpReserve, totalMintSupply),
    treasuryPct: formatPct(lockedTreasury, totalMintSupply),
    totalPct: formatPct(totalMintSupply, totalMintSupply),
  };
}

export function shortenedWalletTag(address: string): string {
  const trimmed = address.trim();
  return trimmed.slice(0, 6);
}

export function saltBackupFilename(auctionId: string | number | bigint, bidder: string): string {
  return "ciphdocks-salt-auction" + String(auctionId) + "-" + shortenedWalletTag(bidder) + ".json";
}

export function receiptWalletMismatchMessage(storedBidder: string, connectedWallet: string): string {
  return (
    "This salt backup belongs to a different bidder wallet (" +
    storedBidder +
    "). The connected wallet is " +
    connectedWallet +
    ". Switch to the wallet that created this salt before revealing."
  );
}

export function revealWindowSeconds(commitEnd: bigint, revealEnd: bigint): bigint {
  return revealEnd > commitEnd ? revealEnd - commitEnd : 0n;
}

export function formatRevealWindowLabel(commitEnd: bigint, revealEnd: bigint): string {
  const seconds = revealWindowSeconds(commitEnd, revealEnd);
  if (seconds <= 0n) return "Reveal window: unavailable (reveal_end must be after commit_end).";
  const minutes = seconds / 60n;
  const rem = seconds % 60n;
  const duration =
    rem === 0n
      ? minutes.toString() + (minutes === 1n ? " minute" : " minutes")
      : minutes.toString() + "m " + rem.toString() + "s";
  return (
    "Reveal window: " +
    duration +
    " (commit_end → reveal_end). Bidders must reveal sealed bids in this window."
  );
}

export function hashedBidSummary(bidUsdc: string, bidBaseUnits: string | null): string {
  if (!bidBaseUnits) return "Enter a valid USDC bid amount to hash.";
  return "Amount to hash: $" + bidUsdc.trim() + " USDC (" + bidBaseUnits + " base units).";
}

export const DEFAULT_DEVNET_COMMIT_MINUTES = 15;
export const DEFAULT_DEVNET_REVEAL_WINDOW_MINUTES = 30;
export const DEFAULT_DEVNET_REVEAL_MINUTES =
  DEFAULT_DEVNET_COMMIT_MINUTES + DEFAULT_DEVNET_REVEAL_WINDOW_MINUTES;
