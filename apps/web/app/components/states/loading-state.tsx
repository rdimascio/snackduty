import type { ReactNode } from "react";

export function LoadingState({ label = "Loading your team" }: { label?: string }): ReactNode {
  return (
    <section aria-busy="true" aria-label={label} className="space-y-6" role="status">
      <span className="sr-only">{label}</span>
      <div aria-hidden="true" className="space-y-2">
        <div className="h-4 w-32 animate-pulse rounded-md bg-secondary" />
        <div className="h-8 w-56 animate-pulse rounded-lg bg-secondary" />
      </div>
      <div aria-hidden="true" className="space-y-3">
        <div className="h-28 animate-pulse rounded-2xl bg-card shadow-card" />
        <div className="h-28 animate-pulse rounded-2xl bg-card shadow-card" />
        <div className="h-28 animate-pulse rounded-2xl bg-card shadow-card" />
      </div>
    </section>
  );
}
