import type { ReactNode } from "react";

import { ButtonLink } from "../ui/button";

export function ErrorState({
  title = "Something went sideways",
  description = "We couldn't load this page. Try again, or head back to a safe place.",
  href = "/",
}: {
  title?: string;
  description?: string;
  href?: string;
}): ReactNode {
  return (
    <section
      className="mx-auto max-w-lg rounded-3xl border border-border bg-card px-6 py-10 text-center shadow-card sm:px-10"
      role="alert"
    >
      <p className="font-display text-5xl font-bold tracking-tight text-sun-foreground/80">
        Foul ball
      </p>
      <h1 className="mt-4 font-display text-2xl font-bold tracking-tight">{title}</h1>
      <p className="mt-2 leading-7 text-muted-foreground">{description}</p>
      <ButtonLink className="mt-6" href={href}>
        Try a fresh start
      </ButtonLink>
    </section>
  );
}
