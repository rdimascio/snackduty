import type { ReactNode } from "react";

import { Brand } from "../components/brand";
import { ErrorState } from "../components/states/error-state";

export function NotFoundState(): ReactNode {
  return (
    <ErrorState
      title="That page isn't on the roster"
      description="The page may have moved, or the address may be incomplete."
    />
  );
}

export default function NotFound(): ReactNode {
  return (
    <main
      className="flex min-h-dvh flex-col items-center justify-center gap-8 px-4 py-12"
      id="main-content"
    >
      <a aria-label="Snackday home" className="rounded-lg" href="/">
        <Brand />
      </a>
      <div className="w-full">
        <NotFoundState />
      </div>
    </main>
  );
}
