import type { X402Network } from "./networks.ts";

export interface PaymentRequirements {
  scheme: "exact";
  network: X402Network;
  asset: string;
  payTo: string;
  maxAmountRequired: string; // integer string in 6-decimal USDC base units
  resource: string;
  maxTimeoutSeconds?: number;
}

export interface EvmEip3009Authorization {
  from: string;
  to: string;
  value: string;       // integer base units
  validAfter: number;  // unix seconds
  validBefore: number; // unix seconds
  nonce: string;       // 0x-prefixed 32-byte hex
}

export interface EvmPaymentPayload {
  x402Version: 2;
  scheme: "exact";
  network: "eip155:8453" | "eip155:84532";
  asset: string;
  payload: {
    authorization: EvmEip3009Authorization;
    signature: string;
  };
}

export interface StellarAuthorization {
  from: string;          // Stellar account or Ed25519 public key hex/SPKI
  to: string;
  value: string;         // integer base units
  validAfter: number;
  validBefore: number;
  nonce: string;         // 0x-prefixed 32-byte hex
  publicKeyDerHex: string; // Ed25519 SPKI DER hex for cryptographic verification
}

export interface StellarPaymentPayload {
  x402Version: 2;
  scheme: "exact";
  network: "stellar:pubnet" | "stellar:testnet";
  asset: string;
  payload: {
    authorization: StellarAuthorization;
    signatureHex: string;
  };
}

export type X402PaymentPayload = EvmPaymentPayload | StellarPaymentPayload;

export interface VerifyResult {
  valid: boolean;
  reason?: string;
  payer?: string;
  amount?: bigint;
  network?: X402Network;
  nonceKey?: string;
}

export interface SettleResult {
  settled: boolean;
  reason?: string;
  txRef?: string;
  payer?: string;
  amount?: bigint;
  network?: X402Network;
}
