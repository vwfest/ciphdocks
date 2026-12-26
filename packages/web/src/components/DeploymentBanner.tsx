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
          <h2>Network status</h2>
          <span className="badge">{deployed ? "Live Devnet" : "Local Preview · Devnet"}</span>
        </div>
        <p className="muted small">
          {deployed
            ? "The CiphDocks Solana program is deployed on Solana Devnet."
            : "Solana program is built and verified locally (SBPFv3) and ready for Devnet. The free Devnet faucet was rate limited, so it is not deployed yet. This screen does not submit transactions."}
        </p>
        <div className="quote-box">
          <div className="row between"><span>Chain ID</span><span>900 · solana:devnet</span></div>
          <div className="row between"><span>Program</span>{deployed && solana.explorer ? <a className="mono" href={solana.explorer} target="_blank" rel="noreferrer">{solana.programId}</a> : <span className="mono">{deployed ? solana.programId : "Not deployed yet"}</span>}</div>
          <div className="row between"><span>Circle Devnet USDC mint</span><span className="mono">{solana.usdcMint}</span></div>
          {deployed && solana.deploySignature ? <div className="row between"><span>Deploy transaction</span><a className="mono" href={solana.deployTxExplorer} target="_blank" rel="noreferrer">{solana.deploySignature.slice(0, 8)}…{solana.deploySignature.slice(-8)}</a></div> : null}
          <div className="row between"><span>Token program</span><span>Classic SPL Token only (Token-2022 rejected)</span></div>
        </div>
      </section>
    );
  }

  if (chain === "stellar") {
    const auction = stellar.contracts["ciphdocks-auction"];
    const account = stellar.contracts["ciphdocks-mldsa-account"];
    return (
      <section className="card" aria-label="Deployment status">
        <div className="card-head">
          <h2>Network status</h2>
          <span className="badge">Live Testnet</span>
        </div>
        <p className="muted small">Stellar Testnet contracts are deployed. Reads below are the recorded deployment IDs.</p>
        <div className="quote-box">
          <div className="row between"><span>Auction escrow</span><a href={auction.explorer} target="_blank" rel="noreferrer">{auction.contractId}</a></div>
          <div className="row between"><span>ML-DSA account v2</span><a href={account.explorer} target="_blank" rel="noreferrer">{account.contractId}</a></div>
        </div>
      </section>
    );
  }

  const deployed = Boolean((base as { deployed?: boolean }).deployed);
  return (
    <section className="card" aria-label="Deployment status">
      <div className="card-head">
        <h2>Network status</h2>
        <span className="badge">{deployed ? "Live Testnet" : "Local Preview"}</span>
      </div>
      <p className="muted small">
        {deployed
          ? "Base Sepolia contracts are deployed."
          : "Base Sepolia is not deployed yet. This screen is a local preview and does not submit transactions."}
      </p>
    </section>
  );
}
