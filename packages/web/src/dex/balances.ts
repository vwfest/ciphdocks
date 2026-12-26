import type { ChainId } from "./quotes";

export interface WalletBalance {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  rawBalance: string;
  formattedBalance: string;
  verified: boolean;
  isNative: boolean;
  gasReserveSuggested: string;
  tokenId: string | null;
  spendableRawBalance?: string;
  frozen?: boolean;
}

export interface BalanceResponse {
  chain: ChainId;
  network: string;
  address: string;
  source: string;
  funded: boolean;
  balances: WalletBalance[];
  unverifiedCount: number;
  fetchedAt: string;
  partial?: boolean;
  failedComponents?: string[];
  truncated?: boolean;
}

export const TEST_NETWORK: Record<ChainId, string> = { solana: "devnet", stellar: "testnet", base: "testnet" };
export const NETWORK_LABELS: Record<string, string> = { mainnet: "Mainnet", devnet: "Devnet", testnet: "Testnet", sepolia: "Base Sepolia" };

export function canonicalNetwork(chain: ChainId, network: string): string {
  return chain === "base" && network === "testnet" ? "sepolia" : network;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function validWalletAddress(chain: ChainId, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (chain === "base") return /^0x[0-9a-fA-F]{40}$/.test(value);
  if (chain === "solana") {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
    let n = 0n;
    for (const c of value) n = n * 58n + BigInt(B58.indexOf(c));
    let length = 0;
    while (n > 0n) { length++; n >>= 8n; }
    for (const c of value) { if (c === "1") length++; else break; }
    return length === 32;
  }
  if (!/^G[A-Z2-7]{55}$/.test(value)) return false;
  const bytes: number[] = [];
  let bits = 0, acc = 0;
  for (const c of value) {
    acc = (acc << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) { bytes.push((acc >>> (bits - 8)) & 255); bits -= 8; }
  }
  if (bytes.length !== 35 || bytes[0] !== 48) return false;
  let crc = 0;
  for (const b of bytes.slice(0, 33)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc === (bytes[33] | (bytes[34] << 8));
}

export function formatUnits(value: bigint, decimals: number): string {
  if (value < 0n) value = 0n;
  if (decimals === 0) return value.toString();
  const s = value.toString().padStart(decimals + 1, "0");
  const fraction = s.slice(-decimals).replace(/0+$/, "");
  return s.slice(0, -decimals) + (fraction ? "." + fraction : "");
}

function decimalUnits(value: string, decimals: number): bigint {
  if (!/^[0-9]+(\.[0-9]+)?$/.test(value)) throw new Error("invalid decimal");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error("invalid precision");
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}

export function balanceAmount(balance: WalletBalance, percent: 25 | 50 | 100): { amount: string; reserved: string; note: string } {
  try {
    const d = balance.decimals;
    if (!Number.isInteger(d) || d < 0 || d > 255 || !/^[0-9]+$/.test(balance.rawBalance)) throw new Error("invalid balance");
    const raw = BigInt(balance.rawBalance);
    let available = raw;
    if (balance.spendableRawBalance !== undefined) {
      if (!/^[0-9]+$/.test(balance.spendableRawBalance)) throw new Error("invalid balance");
      const spendable = BigInt(balance.spendableRawBalance);
      if (spendable < available) available = spendable;
    }
    let reserve = 0n;
    if (balance.isNative) {
      const minimum: Record<string, string> = { SOL: "0.005", XLM: "1.01", ETH: "0.0005" };
      const expected: Record<string, number> = { SOL: 9, XLM: 7, ETH: 18 };
      if (!(balance.symbol in minimum) || expected[balance.symbol] !== d) throw new Error("unknown native asset");
      reserve = decimalUnits(minimum[balance.symbol], d);
      const suggested = decimalUnits(balance.gasReserveSuggested, d);
      if (suggested > reserve) reserve = suggested;
    }
    const spendable = available > reserve ? available - reserve : 0n;
    const amount = percent === 100 ? spendable : (spendable * BigInt(percent)) / 100n;
    const reserved = formatUnits(reserve, d);
    let note = "";
    if (reserve > 0n) {
      note = available <= reserve
        ? "No spendable " + balance.symbol + ": the available balance is within the " + reserved + " " + balance.symbol + " reserved for network fees and account minimums."
        : "Reserving " + reserved + " " + balance.symbol + " for network fees and account minimums.";
    } else if (available < raw) {
      note = "Frozen or locked tokens are excluded from this amount.";
    }
    return { amount: formatUnits(amount, d), reserved, note };
  } catch {
    return { amount: "0", reserved: "0", note: "This balance could not be used to fill an amount." };
  }
}

export function shortAddress(address: string): string {
  return address.length > 14 ? address.slice(0, 6) + "…" + address.slice(-4) : address;
}

export function displayBalance(value: string): string {
  const [whole, fraction] = value.split(".");
  if (!fraction || fraction.length <= 6) return value;
  const short = fraction.slice(0, 6).replace(/0+$/, "");
  if (whole === "0" && !short) return "<0.000001";
  return whole + (short ? "." + short : "");
}
