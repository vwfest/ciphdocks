import { useState } from "react";

function shortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

export function CopyAddress({
  address,
  label,
  href,
}: {
  address: string;
  label: string;
  href?: string;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <span className="copy-address">
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="mono">
          {shortAddr(address)}
        </a>
      ) : (
        <span className="mono">{shortAddr(address)}</span>
      )}
      <button
        type="button"
        className="btn subtle copy-btn"
        aria-label={"Copy " + label}
        onClick={() => void copy()}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
