import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

const NOON_UTC = "T12:00:00Z";

function datePart(localDate: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(
    new Date(`${localDate}${NOON_UTC}`),
  );
}

export function DateTile({
  localDate,
  tone = "default",
  className,
}: {
  localDate: string;
  tone?: "default" | "muted" | "strong";
  className?: string;
}): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex w-13 shrink-0 flex-col items-center justify-center rounded-xl border py-1.5 leading-none",
        tone === "strong" && "border-primary bg-primary text-primary-foreground",
        tone === "muted" && "border-border bg-muted text-muted-foreground",
        tone === "default" && "border-border bg-card text-foreground",
        className,
      )}
    >
      <span
        className={cn(
          "text-[0.6875rem] font-semibold uppercase tracking-wide",
          tone === "strong" ? "text-primary-foreground/85" : "text-muted-foreground",
        )}
      >
        {datePart(localDate, { month: "short" })}
      </span>
      <span className="mt-0.5 font-display text-[1.375rem] font-bold tabular-nums">
        {datePart(localDate, { day: "numeric" })}
      </span>
      <span
        className={cn(
          "mt-0.5 text-[0.6875rem] font-medium",
          tone === "strong" ? "text-primary-foreground/85" : "text-muted-foreground",
        )}
      >
        {datePart(localDate, { weekday: "short" })}
      </span>
    </span>
  );
}
