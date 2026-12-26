import stellar from "../deployments/stellar-testnet.json";
import base from "../deployments/base-sepolia.json";
import solana from "../deployments/solana-devnet.json";
import type { ChainId } from "../dex/quotes";

export function DeploymentBanner({ chain }: { chain: ChainId }) {
  if (chain === "solana") {
    const deployed = solana.status === "deployed" && typeof solana.programId === "string";
    return (
      <section className="card" aria-label="Deployment status">
        <div className="card-head">
          <h2>Solana Devnet Status</h2>
          <span className={deployed ? "badge ok" : "badge warn"}>
            {deployed ? "Testnet · Live Devnet" : "Testnet · Local Preview"}
          </span>
        </div>
        <p className="muted small">
          {deployed
            ? "The CiphDocks Solana auction program is deployed on Solana Devnet. ZK auctions remain testnet-only until the multi-party trusted setup ceremony completes."
            : "Solana program is built locally (SBPFv3) and not yet deployed to Devnet."}
        </p>
        <details className="drawer">
          <summary>Contract &amp; deployment details</summary>
          <div className="drawer-body">
            <div className="row between"><span>Chain ID</span><span className="mono">900 · solana:devnet</span></div>
            <div className="row between">
              <span>Program</span>
              {deployed && solana.explorer ? (
                <a className="mono" href={solana.explorer} target="_blank" rel="noopener noreferrer">{solana.programId}</a>
              ) : (
                <span className="mono">{deployed ? solana.programId : "Not deployed yet"}</span>
              )}
            </div>
            <div className="row between"><span>Circle Devnet USDC mint</span><span className="mono">{solana.usdcMint}</span></div>
            {deployed && solana.deploySignature ? (
              <div className="row between">
                <span>Deploy transaction</span>
                <a className="mono" href={solana.deployTxExplorer} target="_blank" rel="noopener noreferrer">
                  {solana.deploySignature.slice(0, 8)}…{solana.deploySignature.slice(-8)}
                </a>
              </div>
            ) : null}
            <div className="row between"><span>Token program</span><span>Classic SPL Token only (Token-2022 rejected)</span></div>
          </div>
        </details>
      </section>
    );
  }

  if (chain === "stellar") {
    const auction = stellar.contracts["ciphdocks-auction"];
    const account = stellar.contracts["ciphdocks-mldsa-account"];
    return (
      <section className="card" aria-label="Deployment status">
        <div className="card-head">
          <h2>Stellar Testnet Status</h2>
          <span className="badge ok">Testnet · Live</span>
        </div>
        <p className="muted small">
          Stellar Testnet Soroban escrow and ML-DSA account contracts are deployed. ZK auctions remain testnet-only until the multi-party ceremony completes.
        </p>
        <details className="drawer">
          <summary>Contract &amp; deployment details</summary>
          <div className="drawer-body">
            <div className="row between"><span>Chain ID</span><span className="mono">2001 · stellar:testnet</span></div>
            <div className="row between">
              <span>Auction escrow</span>
              <a className="mono" href={auction.explorer} target="_blank" rel="noopener noreferrer">{auction.contractId}</a>
            </div>
            <div className="row between">
              <span>ML-DSA account v2</span>
              <a className="mono" href={account.explorer} target="_blank" rel="noopener noreferrer">{account.contractId}</a>
            </div>
            <div className="row between"><span>Circle USDC SAC</span><span className="mono">{stellar.usdcSac}</span></div>
          </div>
        </details>
      </section>
    );
  }

  const deployed = Boolean((base as { deployed?: boolean }).deployed);
  return (
    <section className="card" aria-label="Deployment status">
      <div className="card-head">
        <h2>Base Sepolia Status</h2>
        <span className={deployed ? "badge ok" : "badge warn"}>
          {deployed ? "Testnet · Live" : "Testnet · Local Preview"}
        </span>
      </div>
      <p className="muted small">
        {deployed
          ? "Base Sepolia contracts are deployed."
          : "Base Sepolia escrow contracts are not deployed yet. Commitments below compute locally in your browser against chain ID 84532."}
      </p>
      <details className="drawer">
        <summary>Contract &amp; deployment details</summary>
        <div className="drawer-body">
          <div className="row between"><span>Chain ID</span><span className="mono">84532 · eip155:84532</span></div>
          <div className="row between"><span>Escrow contract</span><span className="mono">{deployed ? "Deployed" : "Not deployed yet (contract_id = 0)"}</span></div>
        </div>
      </details>
    </section>
  );
}
