import type { ReactNode } from "react";

import { Brand } from "../components/brand";
import { ErrorState } from "../components/states/error-state";

export default function ErrorBoundary(): ReactNode {
  return (
    <main
      className="flex min-h-dvh flex-col items-center justify-center gap-8 px-4 py-12"
      id="main-content"
    >
      <a aria-label="Snackday home" className="rounded-lg" href="/">
        <Brand />
      </a>
      <div className="w-full">
        <ErrorState />
      </div>
    </main>
  );
}
