import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

const AVATAR_TONES = [
  "bg-[oklch(0.93_0.05_152)] text-[oklch(0.38_0.1_152)]",
  "bg-[oklch(0.93_0.05_250)] text-[oklch(0.4_0.11_250)]",
  "bg-[oklch(0.94_0.06_70)] text-[oklch(0.42_0.1_60)]",
  "bg-[oklch(0.93_0.05_340)] text-[oklch(0.42_0.12_340)]",
  "bg-[oklch(0.93_0.05_200)] text-[oklch(0.4_0.08_210)]",
  "bg-[oklch(0.93_0.05_30)] text-[oklch(0.45_0.13_30)]",
] as const;

export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const first = words[0]?.[0] ?? "?";
  const last = words.length > 1 ? (words.at(-1)?.[0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
}

function toneFor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}

export function Avatar({
  name,
  size = "md",
  className,
}: {
  name: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-grid shrink-0 place-items-center rounded-full font-semibold",
        size === "sm" && "size-7 text-[0.6875rem]",
        size === "md" && "size-9 text-xs",
        size === "lg" && "size-12 text-sm",
        toneFor(name),
        className,
      )}
    >
      {initialsOf(name)}
    </span>
  );
}
