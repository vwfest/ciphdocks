import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import {
  NETWORKS,
  X402Facilitator,
  signBaseEip3009Payment,
  signStellarPayment,
  type PaymentRequirements,
  type X402Network,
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
}

export interface ScoutQueryReceipt {
  resource: string;
  network: X402Network;
  paidUsdc: bigint;
  txRef: string;
  remainingBudgetUsdc: bigint;
  response: unknown;
}

export class PersonalScoutAgent {
  readonly config: ScoutAgentConfig;
  private totalSpent = 0n;
  private readonly hourBuckets = new Map<number, { hourId: number; amount: bigint }>();

  constructor(config: ScoutAgentConfig) {
    if (config.totalBudgetUsdc < MIN_SCOUT_BUDGET_USDC || config.totalBudgetUsdc > MAX_SCOUT_BUDGET_USDC) {
      throw new Error("Scout budget must be between 5 and 20 USDC");
    }
    if (config.perCallCapUsdc <= 0n || config.dailyCapUsdc <= 0n || config.perCallCapUsdc > config.dailyCapUsdc) {
      throw new Error("Invalid per-call or daily cap");
    }
    if (config.dailyCapUsdc > config.totalBudgetUsdc) {
      throw new Error("Daily cap cannot exceed total scout budget");
    }
    this.config = config;
  }

  spentTotal(): bigint {
    return this.totalSpent;
  }

  remainingBudget(): bigint {
    return this.config.totalBudgetUsdc - this.totalSpent;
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

  async payAndFetch<T>(
    requirements: PaymentRequirements,
    facilitator: X402Facilitator,
    handler: () => T,
    nowSeconds = Math.floor(Date.now() / 1000)
  ): Promise<ScoutQueryReceipt> {
    if (requirements.network !== this.config.network) {
      throw new Error(`Network mismatch: expected ${this.config.network}, got ${requirements.network}`);
    }
    const cost = BigInt(requirements.maxAmountRequired);
    if (cost <= 0n) throw new Error("Invalid x402 cost");
    if (cost > this.config.perCallCapUsdc) {
      throw new Error(`Per-call cap exceeded: ${cost} > ${this.config.perCallCapUsdc}`);
    }
    if (this.spentLast24h(nowSeconds) + cost > this.config.dailyCapUsdc) {
      throw new Error("Daily 24h cap exceeded");
    }
    if (this.totalSpent + cost > this.config.totalBudgetUsdc) {
      throw new Error("Total scout budget exceeded");
    }

    const nonce = "0x" + randomBytes(32).toString("hex");
    const cfg = NETWORKS[this.config.network];
    let payload;

    if (cfg.kind === "evm") {
      if (!this.config.evmWallet) throw new Error("Missing EVM wallet for Base x402");
      payload = await signBaseEip3009Payment(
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
    } else {
      if (!this.config.stellarSigner) throw new Error("Missing Stellar signer for Stellar x402");
      payload = signStellarPayment(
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

    const settlement = facilitator.settle(payload, requirements, nowSeconds);
    if (!settlement.settled || !settlement.txRef) {
      throw new Error("x402 settlement rejected: " + (settlement.reason ?? "unknown"));
    }

    this.totalSpent += cost;
    const curHour = Math.floor(nowSeconds / 3600);
    const slot = curHour % 25;
    const prev = this.hourBuckets.get(slot);
    this.hourBuckets.set(slot, {
      hourId: curHour,
      amount: prev && prev.hourId === curHour ? prev.amount + cost : cost,
    });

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
}
