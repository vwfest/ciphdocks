import { createHash, randomBytes } from "node:crypto";

export type LaunchPackKind = "audit" | "liquidity-mm" | "growth-community" | "full-launch";

export const LAUNCH_PACK_KINDS: Record<LaunchPackKind, string> = {
  audit: "Audit Pack",
  "liquidity-mm": "Liquidity & Market-Making Pack",
  "growth-community": "Growth / Community Pack",
  "full-launch": "Full Launch Pack",
};

/** Chains on which Launch Pack reverse auctions may be posted. */
export const LAUNCH_PACK_CHAINS: Record<number, string> = {
  84532: "eip155:84532",
  8453: "eip155:8453",
  2001: "stellar:testnet",
  900: "solana:devnet",
};

export const MAX_LAUNCH_PACK_BUDGET_MICRO_USDC = 1_000_000_000_000n; // 1,000,000 USDC
export const MAX_AUCTION_DURATION_SECONDS = 7 * 24 * 3600;
export const MAX_OPEN_AUCTIONS_PER_USER = 10;
export const AUCTION_EXPIRY_GRACE_SECONDS = 24 * 3600;
const MAX_SETTLED_RETENTION = 500;
const MAX_BIDS_PER_AUCTION = 128;
const CANON_UINT_RE = /^(0|[1-9][0-9]{0,19})$/;
const ID_RE = /^[A-Za-z0-9_\-:]{1,96}$/;
const AUCTION_ID_RE = /^lp_[0-9a-f]{16}$/;
const COMMIT_RE = /^0x[0-9a-f]{64}$/;
const SALT_RE = /^[A-Za-z0-9_\-]{16,128}$/;

export class LaunchPackError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export interface LaunchPackAuction {
  auctionId: string;
  chainId: number;
  kind: LaunchPackKind;
  brief: string;
  founder: string;
  maxBudgetMicroUsdc: bigint;
  createdAt: number;
  commitDeadline: number;
  revealDeadline: number;
  settled: boolean;
}

interface SealedBid {
  agentId: string;
  commitment: string;
  committedAt: number;
  commitSeq: number;
  revealed: boolean;
  bidMicroUsdc?: bigint;
}

export interface RefundCredit {
  party: string;
  role: "founder" | "agent";
  amountMicroUsdc: bigint;
  reason: string;
  withdrawAlways: true;
}

export interface LaunchPackSettlement {
  auctionId: string;
  chainId: number;
  winnerAgentId: string | null;
  winningBidMicroUsdc: bigint | null;
  escrowedMicroUsdc: bigint;
  paidToWinnerMicroUsdc: bigint;
  refunds: RefundCredit[];
  revealedBids: { agentId: string; bidMicroUsdc: bigint; committedAt: number; commitment: string }[];
  settledAt: number;
}

export function parseMicro(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw > 0n ? raw : null;
  if (typeof raw !== "string" || !CANON_UINT_RE.test(raw)) return null;
  const v = BigInt(raw);
  return v > 0n ? v : null;
}

/** Domain-separated sealed-bid commitment binding chain, auction, agent, bid and salt. */
export function launchPackCommitment(
  chainId: number,
  auctionId: string,
  agentId: string,
  bidMicroUsdc: bigint | string,
  salt: string
): string {
  const msg = JSON.stringify([
    "ciphdocks-launch-pack-commit-v1",
    chainId,
    auctionId,
    agentId,
    bidMicroUsdc.toString(),
    salt,
  ]);
  return "0x" + createHash("sha256").update(msg, "utf8").digest("hex");
}

export function newSalt(): string {
  return randomBytes(24).toString("hex");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export class LaunchPackRegistry {
  private readonly auctions = new Map<string, LaunchPackAuction>();
  private readonly bids = new Map<string, Map<string, SealedBid>>();
  private readonly settlements = new Map<string, LaunchPackSettlement>();
  private readonly credits = new Map<string, RefundCredit & { claimed: boolean }>();
  private seq = 0;

  private getAuction(chainId: unknown, auctionId: unknown): LaunchPackAuction {
    if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || !LAUNCH_PACK_CHAINS[chainId]) {
      throw new LaunchPackError("unsupported_chain");
    }
    if (typeof auctionId !== "string" || !AUCTION_ID_RE.test(auctionId)) throw new LaunchPackError("invalid_auction_id");
    const a = this.auctions.get(auctionId);
    if (!a) throw new LaunchPackError("unknown_auction", 404);
    if (a.chainId !== chainId) throw new LaunchPackError("chain_mismatch");
    return a;
  }

  create(input: unknown, now: number): LaunchPackAuction {
    if (!isPlainObject(input)) throw new LaunchPackError("invalid_body");
    const chainId = input.chainId;
    if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || !LAUNCH_PACK_CHAINS[chainId]) {
      throw new LaunchPackError("unsupported_chain");
    }
    const kind = input.kind;
    if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(LAUNCH_PACK_KINDS, kind)) {
      throw new LaunchPackError("invalid_pack_kind");
    }
    const brief = input.brief ?? "";
    if (typeof brief !== "string" || brief.length > 500) throw new LaunchPackError("invalid_brief");
    const founder = input.founder ?? "founder";
    if (typeof founder !== "string" || !ID_RE.test(founder)) throw new LaunchPackError("invalid_founder");
    const budget = parseMicro(input.maxBudgetMicroUsdc);
    if (budget == null) throw new LaunchPackError("invalid_budget");
    if (budget > MAX_LAUNCH_PACK_BUDGET_MICRO_USDC) throw new LaunchPackError("budget_too_large");

    const commitWindow = input.commitWindowSeconds ?? 3600;
    const revealWindow = input.revealWindowSeconds ?? 3600;
    for (const w of [commitWindow, revealWindow]) {
      if (typeof w !== "number" || !Number.isSafeInteger(w) || w < 1 || w > MAX_AUCTION_DURATION_SECONDS) {
        throw new LaunchPackError("invalid_deadline");
      }
    }
    if ((commitWindow as number) + (revealWindow as number) > MAX_AUCTION_DURATION_SECONDS) {
      throw new LaunchPackError("invalid_deadline");
    }
    // Prune expired abandoned unsettled auctions and excess settled auctions so
    // no attacker can ever globally block other founders from creating auctions.
    let settledCount = 0;
    let userOpenCount = 0;
    for (const [id, a] of this.auctions) {
      if (!a.settled && a.revealDeadline + AUCTION_EXPIRY_GRACE_SECONDS <= now) {
        this.auctions.delete(id);
        this.bids.delete(id);
        continue;
      }
      if (a.settled) {
        settledCount++;
      } else if (a.founder === founder) {
        userOpenCount++;
      }
    }
    if (settledCount > MAX_SETTLED_RETENTION) {
      let toDrop = settledCount - MAX_SETTLED_RETENTION;
      for (const [id, a] of this.auctions) {
        if (toDrop <= 0) break;
        if (a.settled) {
          this.auctions.delete(id);
          this.bids.delete(id);
          toDrop--;
        }
      }
    }
    if (userOpenCount >= MAX_OPEN_AUCTIONS_PER_USER) {
      throw new LaunchPackError("user_auction_limit_exceeded", 429);
    }
    const auctionId = "lp_" + randomBytes(8).toString("hex");
    const auction: LaunchPackAuction = {
      auctionId,
      chainId,
      kind: kind as LaunchPackKind,
      brief,
      founder,
      maxBudgetMicroUsdc: budget,
      createdAt: now,
      commitDeadline: now + (commitWindow as number),
      revealDeadline: now + (commitWindow as number) + (revealWindow as number),
      settled: false,
    };
    this.auctions.set(auctionId, auction);
    this.bids.set(auctionId, new Map());
    return auction;
  }

  commit(input: unknown, now: number): { auctionId: string; agentId: string; commitment: string; committedAt: number } {
    if (!isPlainObject(input)) throw new LaunchPackError("invalid_body");
    const a = this.getAuction(input.chainId, input.auctionId);
    const agentId = input.agentId;
    if (typeof agentId !== "string" || !ID_RE.test(agentId)) throw new LaunchPackError("invalid_agent_id");
    const commitment = typeof input.commitment === "string" ? input.commitment.toLowerCase() : "";
    if (!COMMIT_RE.test(commitment)) throw new LaunchPackError("invalid_commitment");
    if (a.settled) throw new LaunchPackError("already_settled", 409);
    if (now >= a.commitDeadline) throw new LaunchPackError("commit_window_closed", 409);
    const bids = this.bids.get(a.auctionId)!;
    if (bids.has(agentId)) throw new LaunchPackError("duplicate_commit", 409);
    for (const b of bids.values()) {
      if (b.commitment === commitment) throw new LaunchPackError("commitment_already_used", 409);
    }
    if (bids.size >= MAX_BIDS_PER_AUCTION) throw new LaunchPackError("bid_capacity_exceeded", 503);
    this.seq += 1;
    bids.set(agentId, { agentId, commitment, committedAt: now, commitSeq: this.seq, revealed: false });
    return { auctionId: a.auctionId, agentId, commitment, committedAt: now };
  }

  reveal(input: unknown, now: number): { auctionId: string; agentId: string; bidMicroUsdc: bigint } {
    if (!isPlainObject(input)) throw new LaunchPackError("invalid_body");
    const a = this.getAuction(input.chainId, input.auctionId);
    const agentId = input.agentId;
    if (typeof agentId !== "string" || !ID_RE.test(agentId)) throw new LaunchPackError("invalid_agent_id");
    if (a.settled) throw new LaunchPackError("already_settled", 409);
    if (now < a.commitDeadline) throw new LaunchPackError("reveal_window_not_open", 409);
    if (now >= a.revealDeadline) throw new LaunchPackError("reveal_window_closed", 409);
    const bid = this.bids.get(a.auctionId)!.get(agentId);
    if (!bid) throw new LaunchPackError("no_commitment", 404);
    if (bid.revealed) throw new LaunchPackError("already_revealed", 409);
    const amount = parseMicro(input.bidMicroUsdc);
    if (amount == null) throw new LaunchPackError("invalid_bid");
    if (amount > a.maxBudgetMicroUsdc) throw new LaunchPackError("bid_exceeds_max_budget");
    const salt = input.salt;
    if (typeof salt !== "string" || !SALT_RE.test(salt)) throw new LaunchPackError("invalid_salt");
    const expected = launchPackCommitment(a.chainId, a.auctionId, agentId, amount, salt);
    if (expected !== bid.commitment) throw new LaunchPackError("commitment_mismatch");
    bid.revealed = true;
    bid.bidMicroUsdc = amount;
    return { auctionId: a.auctionId, agentId, bidMicroUsdc: amount };
  }

  settle(input: unknown, now: number): LaunchPackSettlement {
    if (!isPlainObject(input)) throw new LaunchPackError("invalid_body");
    // No admin override: any caller-supplied winner/price/recipient is rejected outright.
    for (const k of ["winner", "winnerAgentId", "admin", "override", "forceWinner", "recipient", "withdrawTo"]) {
      if (k in input) throw new LaunchPackError("admin_override_rejected", 403);
    }
    const a = this.getAuction(input.chainId, input.auctionId);
    if (a.settled) throw new LaunchPackError("already_settled", 409);
    if (now < a.revealDeadline) throw new LaunchPackError("reveal_window_open", 409);

    const revealed = [...this.bids.get(a.auctionId)!.values()]
      .filter((b) => b.revealed && b.bidMicroUsdc != null && b.bidMicroUsdc > 0n && b.bidMicroUsdc <= a.maxBudgetMicroUsdc);

    revealed.sort((x, y) => {
      if (x.bidMicroUsdc! !== y.bidMicroUsdc!) return x.bidMicroUsdc! < y.bidMicroUsdc! ? -1 : 1;
      if (x.commitSeq !== y.commitSeq) return x.commitSeq - y.commitSeq; // earliest commit wins ties
      return x.commitment < y.commitment ? -1 : x.commitment > y.commitment ? 1 : 0;
    });

    const refunds: RefundCredit[] = [];
    let winner: SealedBid | null = revealed[0] ?? null;
    let paid = 0n;
    if (winner) {
      paid = winner.bidMicroUsdc!;
      refunds.push({
        party: a.founder,
        role: "founder",
        amountMicroUsdc: a.maxBudgetMicroUsdc - paid,
        reason: "unused_budget",
        withdrawAlways: true,
      });
    } else {
      refunds.push({
        party: a.founder,
        role: "founder",
        amountMicroUsdc: a.maxBudgetMicroUsdc,
        reason: "no_valid_reveal_full_refund",
        withdrawAlways: true,
      });
    }
    // Conservation: payout + refunds == escrowed budget, exactly.
    const refundTotal = refunds.reduce((s, r) => s + r.amountMicroUsdc, 0n);
    if (paid + refundTotal !== a.maxBudgetMicroUsdc) throw new LaunchPackError("conservation_violation", 500);

    a.settled = true;
    const settlement: LaunchPackSettlement = {
      auctionId: a.auctionId,
      chainId: a.chainId,
      winnerAgentId: winner ? winner.agentId : null,
      winningBidMicroUsdc: winner ? winner.bidMicroUsdc! : null,
      escrowedMicroUsdc: a.maxBudgetMicroUsdc,
      paidToWinnerMicroUsdc: paid,
      refunds,
      revealedBids: revealed.map((b) => ({
        agentId: b.agentId,
        bidMicroUsdc: b.bidMicroUsdc!,
        committedAt: b.committedAt,
        commitment: b.commitment,
      })),
      settledAt: now,
    };
    this.settlements.set(a.auctionId, settlement);
    for (const r of refunds) {
      if (r.amountMicroUsdc > 0n) this.credits.set(a.auctionId + ":" + r.party, { ...r, claimed: false });
    }
    return settlement;
  }

  /** Pull-based refund claim. Only the credited party can claim, exactly once. Never pausable. */
  claimRefund(chainId: unknown, auctionId: unknown, party: unknown): RefundCredit {
    const a = this.getAuction(chainId, auctionId);
    if (typeof party !== "string" || !ID_RE.test(party)) throw new LaunchPackError("invalid_party");
    if (!a.settled) throw new LaunchPackError("not_settled", 409);
    const c = this.credits.get(a.auctionId + ":" + party);
    if (!c) throw new LaunchPackError("nothing_to_claim", 404);
    if (c.claimed) throw new LaunchPackError("already_claimed", 409);
    c.claimed = true;
    const { claimed: _c, ...rest } = c;
    return rest;
  }

  list(): Record<string, unknown>[] {
    return [...this.auctions.values()].map((a) => this.view(a));
  }

  view(a: LaunchPackAuction): Record<string, unknown> {
    const bids = this.bids.get(a.auctionId)!;
    const s = this.settlements.get(a.auctionId);
    return {
      auctionId: a.auctionId,
      chainId: a.chainId,
      network: LAUNCH_PACK_CHAINS[a.chainId],
      kind: a.kind,
      packName: LAUNCH_PACK_KINDS[a.kind],
      brief: a.brief,
      founder: a.founder,
      maxBudgetMicroUsdc: a.maxBudgetMicroUsdc.toString(),
      createdAt: a.createdAt,
      commitDeadline: a.commitDeadline,
      revealDeadline: a.revealDeadline,
      commits: bids.size,
      reveals: [...bids.values()].filter((b) => b.revealed).length,
      settled: a.settled,
      settlement: s
        ? {
            winnerAgentId: s.winnerAgentId,
            winningBidMicroUsdc: s.winningBidMicroUsdc?.toString() ?? null,
            paidToWinnerMicroUsdc: s.paidToWinnerMicroUsdc.toString(),
            refunds: s.refunds.map((r) => ({ ...r, amountMicroUsdc: r.amountMicroUsdc.toString() })),
          }
        : null,
    };
  }

  get(auctionId: string): LaunchPackAuction | undefined {
    return this.auctions.get(auctionId);
  }

  // ------------------------------------------------------------ persistence hooks
  exportState(): LaunchPackPersistedState {
    return {
      seq: this.seq,
      auctions: [...this.auctions.values()].map((a) => ({ ...a, maxBudgetMicroUsdc: a.maxBudgetMicroUsdc.toString() })),
      bids: [...this.bids.entries()].flatMap(([auctionId, m]) =>
        [...m.values()].map((b) => ({
          auctionId,
          agentId: b.agentId,
          commitment: b.commitment,
          committedAt: b.committedAt,
          commitSeq: b.commitSeq,
          revealed: b.revealed,
          bidMicroUsdc: b.bidMicroUsdc != null ? b.bidMicroUsdc.toString() : null,
        }))
      ),
      settlements: [...this.settlements.values()].map((x) => ({
        ...x,
        winningBidMicroUsdc: x.winningBidMicroUsdc != null ? x.winningBidMicroUsdc.toString() : null,
        escrowedMicroUsdc: x.escrowedMicroUsdc.toString(),
        paidToWinnerMicroUsdc: x.paidToWinnerMicroUsdc.toString(),
        refunds: x.refunds.map((r) => ({ ...r, amountMicroUsdc: r.amountMicroUsdc.toString() })),
        revealedBids: x.revealedBids.map((b) => ({ ...b, bidMicroUsdc: b.bidMicroUsdc.toString() })),
      })),
      credits: [...this.credits.entries()].map(([key, c]) => ({ key, ...c, amountMicroUsdc: c.amountMicroUsdc.toString() })),
    };
  }

  importState(st: LaunchPackPersistedState): void {
    this.auctions.clear();
    this.bids.clear();
    this.settlements.clear();
    this.credits.clear();
    this.seq = Number.isSafeInteger(st.seq) ? st.seq : 0;
    for (const a of st.auctions ?? []) {
      this.auctions.set(a.auctionId, { ...a, maxBudgetMicroUsdc: BigInt(a.maxBudgetMicroUsdc) } as LaunchPackAuction);
      if (!this.bids.has(a.auctionId)) this.bids.set(a.auctionId, new Map());
    }
    for (const b of st.bids ?? []) {
      const m = this.bids.get(b.auctionId);
      if (!m) continue;
      const bid: SealedBid = {
        agentId: b.agentId,
        commitment: b.commitment,
        committedAt: b.committedAt,
        commitSeq: b.commitSeq,
        revealed: !!b.revealed,
      };
      if (b.bidMicroUsdc != null) bid.bidMicroUsdc = BigInt(b.bidMicroUsdc);
      m.set(b.agentId, bid);
      if (b.commitSeq > this.seq) this.seq = b.commitSeq;
    }
    for (const x of st.settlements ?? []) {
      this.settlements.set(x.auctionId, {
        ...x,
        winningBidMicroUsdc: x.winningBidMicroUsdc != null ? BigInt(x.winningBidMicroUsdc) : null,
        escrowedMicroUsdc: BigInt(x.escrowedMicroUsdc),
        paidToWinnerMicroUsdc: BigInt(x.paidToWinnerMicroUsdc),
        refunds: (x.refunds ?? []).map((r: any) => ({ ...r, amountMicroUsdc: BigInt(r.amountMicroUsdc) })),
        revealedBids: (x.revealedBids ?? []).map((b: any) => ({ ...b, bidMicroUsdc: BigInt(b.bidMicroUsdc) })),
      } as LaunchPackSettlement);
    }
    for (const c of st.credits ?? []) {
      const { key, ...rest } = c;
      this.credits.set(key, { ...rest, amountMicroUsdc: BigInt(c.amountMicroUsdc) } as RefundCredit & { claimed: boolean });
    }
  }
}

export interface LaunchPackPersistedState {
  seq: number;
  auctions: any[];
  bids: any[];
  settlements: any[];
  credits: any[];
}
