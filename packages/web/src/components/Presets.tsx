import type { ReactNode } from "react";

export interface PresetOption {
  label: string;
  value: string;
  recommended?: boolean;
}

/**
 * One-tap autofill chips. Tapping a chip writes its value into the paired input
 * immediately. The chip whose value equals the current input is highlighted, and
 * the recommended chip is marked so the sensible default is obvious on load.
 */
export function PresetRow({
  label,
  options,
  current,
  onPick,
}: {
  label: string;
  options: readonly PresetOption[];
  current: string;
  onPick: (value: string) => void;
}): ReactNode {
  return (
    <div className="preset-row" role="group" aria-label={label + " presets"}>
      <span className="preset-label">{label}</span>
      <div className="preset-chips">
        {options.map((o) => {
          const active = current.trim() === o.value;
          return (
            <button
              key={o.value}
              type="button"
              className={"preset-chip" + (active ? " active" : "") + (o.recommended ? " recommended" : "")}
              aria-pressed={active}
              title={o.recommended ? "Recommended" : undefined}
              onClick={() => onPick(o.value)}
            >
              {o.label}
              {o.recommended && <span className="preset-rec"> · best</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
