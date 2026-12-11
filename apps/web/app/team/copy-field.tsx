import type { ReactNode } from "react";
import { useId, useState } from "react";

import { Check, Copy } from "lucide-react";

import { buttonClass, fieldClass, labelClass } from "../components/ui/styles";
import { cn } from "../lib/utils";

export function absoluteUrl(path: string): string {
  const origin = globalThis.location?.origin;
  return origin === undefined ? path : new URL(path, origin).toString();
}

export function CopyField({ label, value }: { label: string; value: string }): ReactNode {
  const id = useId();
  const [attempt, setAttempt] = useState<
    { readonly outcome: "copied" | "manual"; readonly value: string } | undefined
  >();
  const state = attempt?.value === value ? attempt.outcome : "idle";

  async function copy(): Promise<void> {
    const copying = value;
    try {
      await navigator.clipboard.writeText(copying);
      setAttempt({ outcome: "copied", value: copying });
    } catch {
      const input = document.getElementById(id);
      if (input instanceof HTMLInputElement) input.select();
      setAttempt({ outcome: "manual", value: copying });
    }
  }

  const CopyIcon = state === "copied" ? Check : Copy;

  return (
    <div>
      <label className={labelClass} htmlFor={id}>
        {label}
      </label>
      <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
        <input
          className={cn(fieldClass, "mt-0 min-w-0 flex-1 bg-muted/40 font-mono text-xs sm:text-xs")}
          id={id}
          onFocus={(event) => event.currentTarget.select()}
          readOnly
          value={value}
        />
        <button
          className={buttonClass("secondary", "md", "shrink-0")}
          onClick={() => void copy()}
          type="button"
        >
          <CopyIcon aria-hidden="true" className="-ml-0.5 size-4" strokeWidth={1.9} />
          {state === "copied" ? "Copied" : "Copy link"}
        </button>
      </div>
      <p aria-live="polite" className="mt-1.5 text-xs text-muted-foreground" role="status">
        {state === "copied"
          ? "Link copied."
          : state === "manual"
            ? "Copy is blocked here. The link is selected; copy it by hand."
            : ""}
      </p>
    </div>
  );
}
