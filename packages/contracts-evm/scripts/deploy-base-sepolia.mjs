// Deploy CiphDocks Base contracts to Base Sepolia (eip155:84532).
// The deployer private key is read only from BASE_SEPOLIA_PRIVATE_KEY.
// Public addresses are written to deployments/base-sepolia.json.
// Never write the private key to disk or logs.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createCode } from "../../../node_modules/circomlibjs/src/poseidon_gencontract.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const ART = resolve(HERE, "../artifacts");
const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const CHAIN_ID = 84532n;
const USDC = process.env.BASE_SEPOLIA_USDC || "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

function artifact(name) {
  return JSON.parse(readFileSync(resolve(ART, name + ".json"), "utf8"));
}

async function main() {
  const key = process.env.BASE_SEPOLIA_PRIVATE_KEY;
  if (!key) {
    console.error("BASE_SEPOLIA_PRIVATE_KEY is not set. No funded Base Sepolia deployer is configured on this machine.");
    console.error("Fund a Base Sepolia account from a faucet, export its key only in the environment, then run:");
    console.error("  BASE_SEPOLIA_PRIVATE_KEY=0x... node packages/contracts-evm/scripts/deploy-base-sepolia.mjs");
    process.exit(2);
  }
  const router = process.env.BASE_SEPOLIA_V2_ROUTER;
  const factory = process.env.BASE_SEPOLIA_V2_FACTORY;
  if (!router || !factory) {
    console.error("Set BASE_SEPOLIA_V2_ROUTER and BASE_SEPOLIA_V2_FACTORY to the Uniswap V2 or Aerodrome router and factory.");
    process.exit(2);
  }

  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== CHAIN_ID) {
    throw new Error("RPC chain id is " + net.chainId + ", expected 84532");
  }
  const wallet = new ethers.Wallet(key, provider);
  const balance = await provider.getBalance(wallet.address);
  if (balance === 0n) {
    throw new Error("Deployer " + wallet.address + " has 0 ETH on Base Sepolia");
  }

  async function deploy(name, args = [], bytecode) {
    const art = bytecode ? { abi: [], bytecode } : artifact(name);
    const factoryC = new ethers.ContractFactory(art.abi, bytecode || art.bytecode, wallet);
    const c = await factoryC.deploy(...args);
    await c.waitForDeployment();
    return c;
  }

  const verifier = await deploy("CiphDocksBidVerifier");
  const poseidonCode = createCode(6);
  const poseidon = await deploy("poseidon6", [], poseidonCode.startsWith("0x") ? poseidonCode : "0x" + poseidonCode);

  // Seeder is deployed before the escrow, then bound once to the escrow address.
  const seeder = await deploy("CiphDocksV2LpSeeder", [ethers.ZeroAddress, router, factory, USDC]);
  const escrow = await deploy("CiphDocksAuctionEscrow", [
    USDC,
    await verifier.getAddress(),
    await poseidon.getAddress(),
    await seeder.getAddress(),
    wallet.address,
  ]);
  const bindTx = await seeder.bindEscrow(await escrow.getAddress());
  await bindTx.wait();

  const sigVerifier = await deploy("EcdsaSignatureVerifier");
  const walletC = await deploy("CiphDocksAgentWallet", [
    USDC,
    await sigVerifier.getAddress(),
    wallet.address,
    1_000_000n,
    5_000_000n,
  ]);

  const out = {
    network: "eip155:84532",
    chainId: 84532,
    deployer: wallet.address,
    usdc: USDC,
    contracts: {
      CiphDocksBidVerifier: await verifier.getAddress(),
      Poseidon6: await poseidon.getAddress(),
      CiphDocksV2LpSeeder: await seeder.getAddress(),
      CiphDocksAuctionEscrow: await escrow.getAddress(),
      EcdsaSignatureVerifier: await sigVerifier.getAddress(),
      CiphDocksAgentWallet: await walletC.getAddress(),
    },
  };
  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(resolve(ROOT, "deployments/base-sepolia.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
