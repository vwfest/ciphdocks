#!/usr/bin/env bash
# CiphDocks bid_validity circuit: compile + DEV/TESTNET trusted setup.
#
# WARNING: This is a deterministic single-party DEV setup with published
# entropy strings. It is NOT a production multi-party Powers of Tau ceremony
# and NOT a secure Groth16 phase-2 contribution. Anyone who knows the entropy
# can reconstruct the toxic waste and forge proofs. Use only for local
# development and testnet. Mainnet requires an audited multi-party ceremony.
#
# Usage: bash packages/circuits/setup.sh   (from the monorepo root)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CIRCUIT_DIR="$ROOT/packages/circuits"
BUILD="$CIRCUIT_DIR/build"
ART="$CIRCUIT_DIR/artifacts"
SNARKJS="node $ROOT/node_modules/snarkjs/build/cli.cjs"
CIRCOM_BIN="${CIRCOM_BIN:-circom}"

mkdir -p "$BUILD" "$ART"

echo "Compiling bid_validity.circom..."
"$CIRCOM_BIN" "$CIRCUIT_DIR/bid_validity.circom" \
  --r1cs --wasm --sym \
  -l "$ROOT/node_modules" \
  -o "$BUILD"

echo "R1CS info:"
$SNARKJS r1cs info "$BUILD/bid_validity.r1cs"

echo "Powers of Tau (bn128, 2^14) - DEV/TESTNET ONLY..."
$SNARKJS powersoftau new bn128 14 "$BUILD/pot14_0000.ptau" -v >/dev/null
$SNARKJS powersoftau contribute "$BUILD/pot14_0000.ptau" "$BUILD/pot14_0001.ptau" \
  --name="CiphDocks dev/testnet setup (NOT production MPC)" \
  -e="ciphdocks-dev-testnet-only-pot-2026" -v >/dev/null
$SNARKJS powersoftau prepare phase2 "$BUILD/pot14_0001.ptau" "$BUILD/pot14_final.ptau" -v >/dev/null

echo "Groth16 setup - DEV/TESTNET ONLY..."
$SNARKJS groth16 setup "$BUILD/bid_validity.r1cs" "$BUILD/pot14_final.ptau" "$BUILD/bid_validity_0000.zkey" >/dev/null
$SNARKJS zkey contribute "$BUILD/bid_validity_0000.zkey" "$ART/bid_validity.zkey" \
  --name="CiphDocks dev/testnet phase2 (NOT production MPC)" \
  -e="ciphdocks-dev-testnet-only-zkey-2026" -v >/dev/null

$SNARKJS zkey export verificationkey "$ART/bid_validity.zkey" "$ART/verification_key.json"
cp "$BUILD/bid_validity_js/bid_validity.wasm" "$ART/bid_validity.wasm"
cp "$BUILD/bid_validity.r1cs" "$ART/bid_validity.r1cs"

echo "Exporting Solidity verifier..."
$SNARKJS zkey export solidityverifier "$ART/bid_validity.zkey" "$BUILD/verifier_raw.sol" >/dev/null
node "$CIRCUIT_DIR/scripts/rename-solidity-verifier.mjs" "$BUILD/verifier_raw.sol" \
  "$ROOT/packages/contracts-evm/contracts/CiphDocksBidVerifier.sol"

echo "Exporting Soroban verifier key module..."
node "$CIRCUIT_DIR/scripts/export-vk-soroban.mjs" "$ART/verification_key.json" \
  "$ROOT/packages/contracts-stellar/src/vk.rs" \
  "$ROOT/packages/contracts-stellar/src/verification_key.soroban.json"

echo "Done. Artifacts in $ART (dev/testnet setup)."
