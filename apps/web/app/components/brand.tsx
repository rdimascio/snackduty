import type { ReactNode } from "react";

import { cn } from "../lib/utils";

export function BrandMark({ className }: { className?: string }): ReactNode {
  return (
    <svg
      aria-hidden="true"
      className={cn("size-8 shrink-0", className)}
      fill="none"
      viewBox="0 0 32 32"
    >
      <rect fill="oklch(0.52 0.14 152)" height="32" rx="9" width="32" />
      <path d="M5.5 15.5a10.5 10.5 0 0 0 21 0Z" fill="oklch(0.8 0.16 65)" />
      <path d="M8 15.5a8 8 0 0 0 16 0Z" fill="oklch(0.88 0.15 85)" />
      <path
        d="M16 15.5v7.6M16 15.5l-5.4 5.6M16 15.5l5.4 5.6M16 15.5H8.4M16 15.5h7.6"
        stroke="oklch(0.97 0.04 90)"
        strokeLinecap="round"
        strokeWidth="1.3"
      />
      <path
        d="M4.5 15.5h23"
        stroke="oklch(0.995 0.004 100)"
        strokeLinecap="round"
        strokeWidth="1.8"
      />
      <circle cx="16" cy="9" fill="oklch(0.995 0.004 100)" r="3" />
    </svg>
  );
}

export function Brand({ className }: { className?: string }): ReactNode {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <BrandMark />
      <span className="font-display text-[1.125rem] font-bold tracking-tight">Snackday</span>
    </span>
  );
}
