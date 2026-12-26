import stellar from "../deployments/stellar-testnet.json";
import base from "../deployments/base-sepolia.json";
import type { ChainId } from "../dex/quotes";

export function DeploymentBanner({ chain }: { chain: ChainId }) {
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
