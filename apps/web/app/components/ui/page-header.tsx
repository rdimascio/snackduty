import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

export function PageHeader({
  context,
  title,
  description,
  actions,
  className,
}: {
  context?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <header
      className={cn(
        "flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between sm:gap-6",
        className,
      )}
    >
      <div className="min-w-0">
        {context === undefined ? null : (
          <p className="truncate text-sm font-medium text-muted-foreground">{context}</p>
        )}
        <h1 className="mt-0.5 break-words font-display text-[1.75rem] font-bold leading-tight tracking-tight sm:text-[2rem]">
          {title}
        </h1>
        {description === undefined ? null : (
          <p className="mt-1.5 max-w-2xl text-[0.9375rem] leading-6 text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions === undefined ? null : (
        <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>
      )}
    </header>
  );
}

export function SectionHeading({
  id,
  title,
  meta,
  className,
}: {
  id?: string;
  title: ReactNode;
  meta?: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <div className={cn("flex items-baseline justify-between gap-3", className)}>
      <h2 className="font-display text-lg font-bold tracking-tight" id={id}>
        {title}
      </h2>
      {meta === undefined ? null : (
        <div className="shrink-0 text-sm text-muted-foreground">{meta}</div>
      )}
    </div>
  );
}
