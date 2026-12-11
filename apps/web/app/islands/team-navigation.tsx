import type { ReactNode } from "react";

import { defineIsland } from "@lesto/ui";

import { AppNavigationLinks, AppTabBarLinks, sectionForPath } from "../team/navigation";

interface TeamNavigationProps {
  readonly variant?: "sidebar" | "tabs";
}

function Links({
  variant,
  current,
}: TeamNavigationProps & { current: ReturnType<typeof sectionForPath> }): ReactNode {
  const props = current === undefined ? {} : { current };
  return variant === "tabs" ? <AppTabBarLinks {...props} /> : <AppNavigationLinks {...props} />;
}

function TeamNavigation({ variant = "sidebar" }: TeamNavigationProps): ReactNode {
  return <Links current={sectionForPath(globalThis.location?.pathname ?? "")} variant={variant} />;
}

function TeamNavigationFallback({ variant = "sidebar" }: TeamNavigationProps): ReactNode {
  return <Links current={undefined} variant={variant} />;
}

export default defineIsland({
  component: TeamNavigation,
  fallback: TeamNavigationFallback,
  name: "TeamNavigation",
});
