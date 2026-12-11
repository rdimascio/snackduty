import type { ReactNode } from "react";

import { Sparkles } from "lucide-react";

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}): ReactNode {
  return (
    <section
      aria-labelledby="empty-state-title"
      className="rounded-2xl border border-dashed border-input bg-card/60 px-6 py-10 text-center"
    >
      <div
        aria-hidden="true"
        className="mx-auto mb-4 grid size-12 place-items-center rounded-2xl bg-accent text-accent-foreground"
      >
        <Sparkles className="size-5" strokeWidth={2} />
      </div>
      <h2 className="font-display text-lg font-bold tracking-tight" id="empty-state-title">
        {title}
      </h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm leading-6 text-muted-foreground">
        {description}
      </p>
      {action === undefined ? null : <div className="mt-5">{action}</div>}
    </section>
  );
}
