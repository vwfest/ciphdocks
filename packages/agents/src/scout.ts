import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import {
  NETWORKS,
  X402Facilitator,
  signBaseEip3009Payment,
  signStellarPayment,
  signSolanaPayment,
  parseMicroUsdc,
  type PaymentRequirements,
  type X402Network,
  type X402PaymentPayload,
} from "../../x402-facilitator/src/index.ts";

// Hard Personal Scout Agent budget bounds: $5 to $20 USDC (6 decimals)
export const MIN_SCOUT_BUDGET_USDC = 5_000_000n;
export const MAX_SCOUT_BUDGET_USDC = 20_000_000n;

export interface ScoutAgentConfig {
  agentName: string;
  network: X402Network;
  totalBudgetUsdc: bigint;   // must be between $5 and $20 USDC
  perCallCapUsdc: bigint;    // hard per-request cap
  dailyCapUsdc: bigint;      // hard 24h cap
  evmWallet?: ethers.Wallet; // for Base x402 EIP-3009
  stellarSigner?: {
    account: string;
    privateKey: ReturnType<typeof import("node:crypto").createPrivateKey>;
    publicKeyDerHex: string;
  };
  solanaSigner?: {
    account: string;
    privateKey: ReturnType<typeof import("node:crypto").createPrivateKey>;
    publicKeyDerHex: string;
  };
}

export interface ScoutQueryReceipt {
  resource: string;
  network: X402Network;
  paidUsdc: bigint;
  txRef: string;
  remainingBudgetUsdc: bigint;
  response: unknown;
}

interface Reservation {
  id: number;
  amount: bigint;
  at: number;
}

function assertPositiveBigint(v: unknown, label: string): asserts v is bigint {
  if (typeof v !== "bigint") throw new Error(label + " must be an integer micro-USDC bigint");
  if (v <= 0n) throw new Error(label + " must be positive");
}

export class PersonalScoutAgent {
  readonly config: ScoutAgentConfig;
  private totalSpent = 0n;
  private readonly hourBuckets = new Map<number, { hourId: number; amount: bigint }>();
  /** In-flight spends reserved before any await, so concurrent calls cannot both pass the cap check. */
  private readonly reservations = new Map<number, Reservation>();
  private nextReservationId = 1;

  constructor(config: ScoutAgentConfig) {
    if (!config || typeof config !== "object") throw new Error("Invalid scout config");
    if (typeof config.totalBudgetUsdc !== "bigint" ||
        config.totalBudgetUsdc < MIN_SCOUT_BUDGET_USDC || config.totalBudgetUsdc > MAX_SCOUT_BUDGET_USDC) {
      throw new Error("Scout budget must be between 5 and 20 USDC");
    }
    assertPositiveBigint(config.perCallCapUsdc, "Per-call cap");
    assertPositiveBigint(config.dailyCapUsdc, "Daily cap");
    if (config.perCallCapUsdc > config.dailyCapUsdc) {
      throw new Error("Invalid per-call or daily cap");
    }
    if (config.dailyCapUsdc > config.totalBudgetUsdc) {
      throw new Error("Daily cap cannot exceed total scout budget");
    }
    if (typeof config.network !== "string" || !Object.prototype.hasOwnProperty.call(NETWORKS, config.network)) {
      throw new Error("Unsupported scout network");
    }
    this.config = Object.freeze({ ...config });
  }

  spentTotal(): bigint {
    return this.totalSpent;
  }

  reservedTotal(): bigint {
    let sum = 0n;
    for (const r of this.reservations.values()) sum += r.amount;
    return sum;
  }

  remainingBudget(): bigint {
    return this.config.totalBudgetUsdc - this.totalSpent;
  }

  availableBudget(): bigint {
    return this.config.totalBudgetUsdc - this.totalSpent - this.reservedTotal();
  }

  spentLast24h(nowSeconds: number): bigint {
    const curHour = Math.floor(nowSeconds / 3600);
    let sum = 0n;
    for (const b of this.hourBuckets.values()) {
      if (b.amount > 0n && b.hourId <= curHour && curHour - b.hourId < 25) {
        sum += b.amount;
      }
    }
    return sum;
  }

  /** Spent in the trailing 24h plus everything currently reserved (conservative). */
  private committedLast24h(nowSeconds: number): bigint {
    return this.spentLast24h(nowSeconds) + this.reservedTotal();
  }

  /**
   * Atomically check all caps and reserve `cost`. Synchronous: no await between
   * the check and the reservation, so concurrent callers observe prior reservations.
   */
  reserve(cost: bigint, nowSeconds: number): number {
    if (typeof cost !== "bigint" || cost <= 0n) throw new Error("Invalid x402 cost");
    if (cost > this.config.perCallCapUsdc) {
      throw new Error(`Per-call cap exceeded: ${cost} > ${this.config.perCallCapUsdc}`);
    }
    if (this.committedLast24h(nowSeconds) + cost > this.config.dailyCapUsdc) {
      throw new Error("Daily 24h cap exceeded");
    }
    if (this.totalSpent + this.reservedTotal() + cost > this.config.totalBudgetUsdc) {
      throw new Error("Total scout budget exceeded");
    }
    const id = this.nextReservationId++;
    this.reservations.set(id, { id, amount: cost, at: nowSeconds });
    return id;
  }

  /** Release a reservation without charging (payment failed or was rejected). */
  rollback(id: number): void {
    this.reservations.delete(id);
  }

  /** Convert a reservation into recorded spend. */
  commitReservation(id: number, nowSeconds: number): void {
    const r = this.reservations.get(id);
    if (!r) throw new Error("Unknown reservation");
    this.reservations.delete(id);
    this.totalSpent += r.amount;
    const curHour = Math.floor(nowSeconds / 3600);
    const slot = ((curHour % 25) + 25) % 25;
    const prev = this.hourBuckets.get(slot);
    this.hourBuckets.set(slot, {
      hourId: curHour,
      amount: prev && prev.hourId === curHour ? prev.amount + r.amount : r.amount,
    });
  }

  private async signPayment(requirements: PaymentRequirements, cost: bigint, nonce: string, nowSeconds: number): Promise<X402PaymentPayload> {
    const cfg = NETWORKS[this.config.network];
    if (cfg.kind === "evm") {
      if (!this.config.evmWallet) throw new Error("Missing EVM wallet for Base x402");
      return signBaseEip3009Payment(
        this.config.evmWallet,
        this.config.network as "eip155:8453" | "eip155:84532",
        {
          from: this.config.evmWallet.address,
          to: requirements.payTo,
          value: cost.toString(),
          validAfter: nowSeconds - 30,
          validBefore: nowSeconds + 300,
          nonce,
        }
      );
    }
    if (cfg.kind === "solana") {
      if (!this.config.solanaSigner) throw new Error("Missing Solana signer for Solana x402");
      return signSolanaPayment(this.config.solanaSigner.privateKey, {
        from: this.config.solanaSigner.account,
        to: requirements.payTo,
        value: cost.toString(),
        validAfter: nowSeconds - 30,
        validBefore: nowSeconds + 300,
        nonce,
        publicKeyDerHex: this.config.solanaSigner.publicKeyDerHex,
      });
    }
    if (!this.config.stellarSigner) throw new Error("Missing Stellar signer for Stellar x402");
    return signStellarPayment(
      this.config.stellarSigner.privateKey,
      this.config.network as "stellar:pubnet" | "stellar:testnet",
      {
        from: this.config.stellarSigner.account,
        to: requirements.payTo,
        value: cost.toString(),
        validAfter: nowSeconds - 30,
        validBefore: nowSeconds + 300,
        nonce,
        publicKeyDerHex: this.config.stellarSigner.publicKeyDerHex,
      }
    );
  }

  async payAndFetch<T>(
    requirements: PaymentRequirements,
    facilitator: X402Facilitator,
    handler: () => T,
    nowSeconds = Math.floor(Date.now() / 1000)
  ): Promise<ScoutQueryReceipt> {
    if (!requirements || typeof requirements !== "object") throw new Error("Invalid x402 requirements");
    if (requirements.network !== this.config.network) {
      throw new Error(`Network mismatch: expected ${this.config.network}, got ${requirements.network}`);
    }
    if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) throw new Error("Invalid timestamp");
    const cost = parseMicroUsdc(requirements.maxAmountRequired);
    if (cost == null) throw new Error("Invalid x402 cost");

    // Reserve synchronously before the first await.
    const reservation = this.reserve(cost, nowSeconds);

    let settlement;
    try {
      const nonce = "0x" + randomBytes(32).toString("hex");
      const payload = await this.signPayment(requirements, cost, nonce, nowSeconds);
      settlement = facilitator.settle(payload, requirements, nowSeconds);
      if (!settlement.settled || !settlement.txRef) {
        throw new Error("x402 settlement rejected: " + (settlement.reason ?? "unknown"));
      }
      if (settlement.amount !== cost) {
        throw new Error("x402 settlement amount mismatch");
      }
    } catch (err) {
      this.rollback(reservation);
      throw err;
    }

    this.commitReservation(reservation, nowSeconds);

    const response = handler();
    return {
      resource: requirements.resource,
      network: this.config.network,
      paidUsdc: cost,
      txRef: settlement.txRef,
      remainingBudgetUsdc: this.remainingBudget(),
      response,
    };
  }

  // ------------------------------------------------------------ persistence hooks
  exportSpendState(): { totalSpent: string; hourBuckets: { slot: number; hourId: number; amount: string }[] } {
    return {
      totalSpent: this.totalSpent.toString(),
      hourBuckets: [...this.hourBuckets.entries()].map(([slot, b]) => ({ slot, hourId: b.hourId, amount: b.amount.toString() })),
    };
  }

  importSpendState(st: { totalSpent: string; hourBuckets?: { slot: number; hourId: number; amount: string }[] }): void {
    const total = BigInt(st.totalSpent ?? "0");
    if (total < 0n || total > this.config.totalBudgetUsdc) throw new Error("Corrupt scout spend state");
    this.totalSpent = total;
    this.hourBuckets.clear();
    for (const b of st.hourBuckets ?? []) {
      if (!Number.isSafeInteger(b.slot) || b.slot < 0 || b.slot >= 25) continue;
      this.hourBuckets.set(b.slot, { hourId: b.hourId, amount: BigInt(b.amount) });
    }
  }
}
