// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import {
  computeCliffCountdown,
  devnetExplorerAccountUrl,
  solscanDevnetAccountUrl,
} from "../solana/cliff-badge.ts";

export interface TreasuryCliffBadgeProps {
  treasuryPda: string;
  cliffTs: bigint;
  lockedAmount: bigint;
  totalSpent: bigint;
  liveVaultBalance?: bigint | null;
  decimals?: number;
  symbol?: string;
}

/**
 * Strictly read-only judge verification badge for on-chain 365-day TreasuryVault PDAs.
 * Displays live countdown, exact unlock UTC + local timestamps, locked balance,
 * total_spent == 0 status, and direct Solana Explorer / Solscan Devnet links.
 * Zero mutable clock or override hooks.
 */
export function TreasuryCliffBadge({
  treasuryPda,
  cliffTs,
  lockedAmount,
  totalSpent,
  liveVaultBalance,
  decimals = 6,
  symbol = "tokens",
}: TreasuryCliffBadgeProps) {
  const [nowUnixSecs, setNowUnixSecs] = useState<bigint>(() => BigInt(Math.floor(Date.now() / 1000)));

  useEffect(() => {
    const id = window.setInterval(() => {
      setNowUnixSecs(BigInt(Math.floor(Date.now() / 1000)));
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  const state = computeCliffCountdown({
    cliffTs,
    nowUnixSecs,
    totalSpent,
    lockedAmount,
    liveVaultBalance,
    decimals,
  });

  const shortPda = treasuryPda.slice(0, 6) + "…" + treasuryPda.slice(-6);

  return (
    <div
      className="notice ok small"
      data-testid="treasury-cliff-badge"
      style={{
        display: "grid",
        gap: 8,
        padding: "12px 14px",
        borderRadius: 10,
        border: "1px solid rgba(34, 197, 94, 0.35)",
      }}
    >
      <div className="row between wrap gap" style={{ alignItems: "center" }}>
        <strong>
          On-Chain 365-Day Cliff Lock · {state.countdownLabel}
        </strong>
        <span className={state.zeroSpentVerified ? "badge ok" : "badge warn"}>
          {state.spentStatusLabel}
        </span>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
          gap: 8,
        }}
      >
        <div>
          <span className="muted">Locked Balance: </span>
          <strong>
            {state.lockedDisplay} {symbol}
          </strong>
        </div>
        <div>
          <span className="muted">total_spent: </span>
          <strong className="mono">{totalSpent.toString()}</strong>
          {state.zeroSpentVerified ? " (verified 0)" : ""}
        </div>
        <div>
          <span className="muted">Unlock (UTC): </span>
          <strong className="mono">{state.unlockUtc}</strong>
        </div>
        <div>
          <span className="muted">Unlock (Local): </span>
          <strong>{state.unlockLocal}</strong>
        </div>
      </div>

      <div className="row between wrap gap" style={{ alignItems: "center" }}>
        <span className="muted">
          Read-only on-chain verification · TreasuryVault PDA{" "}
          <span className="mono">{shortPda}</span>
        </span>
        <span className="row gap">
          <a
            href={devnetExplorerAccountUrl(treasuryPda)}
            target="_blank"
            rel="noopener noreferrer"
            className="mono"
          >
            Solana Explorer ↗
          </a>
          <a
            href={solscanDevnetAccountUrl(treasuryPda)}
            target="_blank"
            rel="noopener noreferrer"
            className="mono"
          >
            Solscan ↗
          </a>
        </span>
      </div>
    </div>
  );
}
