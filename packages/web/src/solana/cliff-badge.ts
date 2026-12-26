// SPDX-License-Identifier: Apache-2.0
/**
 * Strictly read-only helpers for the Colosseum judge-facing 365-day TreasuryVault cliff
 * verification badge. Zero mutable clock or override hooks — all values derive purely
 * from immutable on-chain TreasuryVault PDA state and current wall-clock Unix seconds.
 */

import { formatBaseUnits } from "./devnet.ts";

export interface CliffCountdownInput {
  cliffTs: bigint;
  nowUnixSecs: bigint;
  totalSpent: bigint;
  lockedAmount: bigint;
  liveVaultBalance?: bigint | null;
  decimals?: number;
}

export interface CliffCountdownState {
  isLocked: boolean;
  remainingSecs: bigint;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  countdownLabel: string;
  unlockUtc: string;
  unlockLocal: string;
  zeroSpentVerified: boolean;
  spentStatusLabel: string;
  effectiveBalance: bigint;
  lockedDisplay: string;
}

export function devnetExplorerAccountUrl(address: string): string {
  return "https://explorer.solana.com/address/" + encodeURIComponent(address) + "?cluster=devnet";
}

export function solscanDevnetAccountUrl(address: string): string {
  return "https://solscan.io/account/" + encodeURIComponent(address) + "?cluster=devnet";
}

export function computeCliffCountdown(input: CliffCountdownInput): CliffCountdownState {
  const decimals = input.decimals ?? 6;
  const isLocked = input.nowUnixSecs < input.cliffTs;
  const remainingSecs = isLocked ? input.cliffTs - input.nowUnixSecs : 0n;

  const days = Number(remainingSecs / 86_400n);
  const hours = Number((remainingSecs % 86_400n) / 3_600n);
  const minutes = Number((remainingSecs % 3_600n) / 60n);
  const seconds = Number(remainingSecs % 60n);

  const countdownLabel = isLocked
    ? `${days}d ${String(hours).padStart(2, "0")}h ${String(minutes).padStart(2, "0")}m remaining`
    : "Cliff reached (unlocked)";

  const unlockDate = new Date(Number(input.cliffTs) * 1000);
  const unlockUtc = unlockDate.toISOString().replace("T", " ").replace(/\.000Z$/, " UTC");
  const unlockLocal = unlockDate.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });

  const zeroSpentVerified = input.totalSpent === 0n;
  const spentStatusLabel = zeroSpentVerified
    ? isLocked
      ? "0 spent on-chain · Immutable 365-day cliff"
      : "0 spent on-chain"
    : `${formatBaseUnits(input.totalSpent, decimals)} tokens spent post-cliff`;

  const effectiveBalance = input.liveVaultBalance ?? input.lockedAmount;
  const lockedDisplay = formatBaseUnits(effectiveBalance, decimals);

  return {
    isLocked,
    remainingSecs,
    days,
    hours,
    minutes,
    seconds,
    countdownLabel,
    unlockUtc,
    unlockLocal,
    zeroSpentVerified,
    spentStatusLabel,
    effectiveBalance,
    lockedDisplay,
  };
}
