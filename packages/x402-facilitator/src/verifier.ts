import { createHash, createPublicKey, verify as cryptoVerify, sign as cryptoSign } from "node:crypto";
import { ethers } from "ethers";
import { getNetworkConfig } from "./networks.ts";
import type {
  EvmEip3009Authorization,
  EvmPaymentPayload,
  PaymentRequirements,
  SettleResult,
  StellarAuthorization,
  StellarPaymentPayload,
  VerifyResult,
  X402PaymentPayload,
} from "./types.ts";

const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^[0-9]+$/;

export interface NonceStore {
  has(key: string): boolean;
  add(key: string): void;
}

export class MemoryNonceStore implements NonceStore {
  private readonly seen = new Set<string>();
  has(key: string): boolean {
    return this.seen.has(key);
  }
  add(key: string): void {
    this.seen.add(key);
  }
  size(): number {
    return this.seen.size;
  }
}

export function eip3009Domain(network: "eip155:8453" | "eip155:84532") {
  const cfg = getNetworkConfig(network);
  if (!cfg || cfg.kind !== "evm" || cfg.chainId == null) {
    throw new Error("Unsupported EVM network: " + network);
  }
  return {
    name: cfg.usdcName,
    version: cfg.usdcVersion,
    chainId: cfg.chainId,
    verifyingContract: cfg.usdcAsset,
  };
}

export async function signBaseEip3009Payment(
  wallet: ethers.Wallet | ethers.HDNodeWallet,
  network: "eip155:8453" | "eip155:84532",
  auth: EvmEip3009Authorization
): Promise<EvmPaymentPayload> {
  const cfg = getNetworkConfig(network)!;
  const domain = eip3009Domain(network);
  const signature = await wallet.signTypedData(domain, EIP3009_TYPES, auth);
  return {
    x402Version: 2,
    scheme: "exact",
    network,
    asset: cfg.usdcAsset,
    payload: { authorization: auth, signature },
  };
}

export function canonicalStellarAuthBytes(
  network: "stellar:pubnet" | "stellar:testnet",
  asset: string,
  auth: StellarAuthorization
): Buffer {
  // Length-delimited domain-separated message prevents field concatenation ambiguity.
  const msg = JSON.stringify([
    "ciphdocks-x402-stellar-v2",
    network,
    asset,
    auth.from,
    auth.to,
    auth.value,
    auth.validAfter,
    auth.validBefore,
    auth.nonce.toLowerCase(),
  ]);
  return Buffer.from(msg, "utf8");
}

export function signStellarPayment(
  privateKey: ReturnType<typeof import("node:crypto").createPrivateKey>,
  network: "stellar:pubnet" | "stellar:testnet",
  auth: StellarAuthorization
): StellarPaymentPayload {
  const cfg = getNetworkConfig(network)!;
  const data = canonicalStellarAuthBytes(network, cfg.usdcAsset, auth);
  const sig = cryptoSign(null, data, privateKey);
  return {
    x402Version: 2,
    scheme: "exact",
    network,
    asset: cfg.usdcAsset,
    payload: {
      authorization: auth,
      signatureHex: sig.toString("hex"),
    },
  };
}

function parseAmount(raw: string): bigint | null {
  if (!UINT_RE.test(raw)) return null;
  try {
    const v = BigInt(raw);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

export function verifyX402Payment(
  payment: X402PaymentPayload,
  requirements: PaymentRequirements,
  options?: { nowSeconds?: number; nonceStore?: NonceStore }
): VerifyResult {
  const now = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (payment.x402Version !== 2 || payment.scheme !== "exact" || requirements.scheme !== "exact") {
    return { valid: false, reason: "unsupported_scheme_or_version" };
  }
  const cfg = getNetworkConfig(payment.network);
  if (!cfg || payment.network !== requirements.network) {
    return { valid: false, reason: "network_mismatch" };
  }
  if (payment.asset.toLowerCase() !== cfg.usdcAsset.toLowerCase() ||
      requirements.asset.toLowerCase() !== cfg.usdcAsset.toLowerCase()) {
    return { valid: false, reason: "asset_mismatch" };
  }

  const requiredAmount = parseAmount(requirements.maxAmountRequired);
  if (requiredAmount == null) {
    return { valid: false, reason: "invalid_required_amount" };
  }

  if (cfg.kind === "evm" && (payment.network === "eip155:8453" || payment.network === "eip155:84532")) {
    const evmPayment = payment as EvmPaymentPayload;
    const auth = evmPayment.payload?.authorization;
    if (!auth || !evmPayment.payload?.signature) return { valid: false, reason: "missing_payload" };
    if (!BYTES32_RE.test(auth.nonce)) return { valid: false, reason: "invalid_nonce" };
    if (!ethers.isAddress(auth.from) || !ethers.isAddress(auth.to) || !ethers.isAddress(requirements.payTo)) {
      return { valid: false, reason: "invalid_address" };
    }
    if (auth.to.toLowerCase() !== requirements.payTo.toLowerCase()) {
      return { valid: false, reason: "recipient_mismatch" };
    }
    const amount = parseAmount(auth.value);
    if (amount == null || amount < requiredAmount) {
      return { valid: false, reason: "insufficient_amount" };
    }
    if (now < auth.validAfter) return { valid: false, reason: "not_yet_valid" };
    if (now >= auth.validBefore) return { valid: false, reason: "expired" };

    const nonceKey = `${payment.network}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
    if (options?.nonceStore?.has(nonceKey)) {
      return { valid: false, reason: "nonce_replayed" };
    }

    try {
      const domain = eip3009Domain(payment.network);
      const recovered = ethers.verifyTypedData(domain, EIP3009_TYPES, auth, evmPayment.payload.signature);
      if (recovered.toLowerCase() !== auth.from.toLowerCase()) {
        return { valid: false, reason: "invalid_signature" };
      }
      return { valid: true, payer: recovered, amount, network: payment.network, nonceKey };
    } catch {
      return { valid: false, reason: "invalid_signature" };
    }
  }

  if (cfg.kind === "stellar" && (payment.network === "stellar:pubnet" || payment.network === "stellar:testnet")) {
    const stPayment = payment as StellarPaymentPayload;
    const auth = stPayment.payload?.authorization;
    if (!auth || !stPayment.payload?.signatureHex) return { valid: false, reason: "missing_payload" };
    if (!BYTES32_RE.test(auth.nonce)) return { valid: false, reason: "invalid_nonce" };
    if (auth.to !== requirements.payTo) return { valid: false, reason: "recipient_mismatch" };
    const amount = parseAmount(auth.value);
    if (amount == null || amount < requiredAmount) {
      return { valid: false, reason: "insufficient_amount" };
    }
    if (now < auth.validAfter) return { valid: false, reason: "not_yet_valid" };
    if (now >= auth.validBefore) return { valid: false, reason: "expired" };

    const nonceKey = `${payment.network}:${auth.from}:${auth.nonce.toLowerCase()}`;
    if (options?.nonceStore?.has(nonceKey)) {
      return { valid: false, reason: "nonce_replayed" };
    }

    try {
      const pubKey = createPublicKey({
        key: Buffer.from(auth.publicKeyDerHex, "hex"),
        format: "der",
        type: "spki",
      });
      const data = canonicalStellarAuthBytes(payment.network, payment.asset, auth);
      const sigBuf = Buffer.from(stPayment.payload.signatureHex, "hex");
      const ok = cryptoVerify(null, data, pubKey, sigBuf);
      if (!ok) return { valid: false, reason: "invalid_signature" };
      return { valid: true, payer: auth.from, amount, network: payment.network, nonceKey };
    } catch {
      return { valid: false, reason: "invalid_signature" };
    }
  }

  return { valid: false, reason: "unsupported_network" };
}

export class X402Facilitator {
  private readonly nonces: NonceStore;
  private readonly settlements = new Map<string, SettleResult>();

  constructor(nonceStore: NonceStore = new MemoryNonceStore()) {
    this.nonces = nonceStore;
  }

  verify(payment: X402PaymentPayload, requirements: PaymentRequirements, nowSeconds?: number): VerifyResult {
    return verifyX402Payment(payment, requirements, { nowSeconds, nonceStore: this.nonces });
  }

  settle(payment: X402PaymentPayload, requirements: PaymentRequirements, nowSeconds?: number): SettleResult {
    const v = this.verify(payment, requirements, nowSeconds);
    if (!v.valid || !v.nonceKey) {
      return { settled: false, reason: v.reason ?? "verification_failed" };
    }
    this.nonces.add(v.nonceKey);
    const txRef = "0x" + createHash("sha256").update(v.nonceKey + ":" + (v.amount ?? 0n).toString()).digest("hex");
    const res: SettleResult = {
      settled: true,
      txRef,
      payer: v.payer,
      amount: v.amount,
      network: v.network,
    };
    this.settlements.set(txRef, res);
    return res;
  }

  getSettlement(txRef: string): SettleResult | undefined {
    return this.settlements.get(txRef);
  }
}

export function encodePaymentHeader(payload: X402PaymentPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodePaymentHeader(header: string): X402PaymentPayload | null {
  try {
    return JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as X402PaymentPayload;
  } catch {
    return null;
  }
}
