import type { ReactNode } from "react";

import { LoadingState } from "../components/states/loading-state";

export default function Loading(): ReactNode {
  return (
    <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6 lg:px-10" id="main-content">
      <LoadingState label="Loading Snackday" />
    </main>
  );
}
