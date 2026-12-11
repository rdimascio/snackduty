import type { ReactNode } from "react";

import { CalendarDays, CircleUserRound, ClipboardList, House, Shield, Users } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { cn } from "../lib/utils";

interface AppSection {
  readonly href: string;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly inTabBar: boolean;
}

export const appSections = [
  { href: "/app", label: "Home", icon: House, inTabBar: true },
  { href: "/app/schedule", label: "Schedule", icon: CalendarDays, inTabBar: true },
  { href: "/app/duties", label: "Duties", icon: ClipboardList, inTabBar: true },
  { href: "/app/roster", label: "Roster", icon: Users, inTabBar: true },
  { href: "/app/team", label: "Team", icon: Shield, inTabBar: true },
  { href: "/app/account", label: "Account", icon: CircleUserRound, inTabBar: false },
] as const satisfies readonly AppSection[];

export type AppSectionHref = (typeof appSections)[number]["href"];

export const ACCOUNT_HREF: AppSectionHref = "/app/account";

export function sectionForPath(pathname: string): AppSectionHref | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/u, "") : pathname;
  if (path === "/app") return "/app";
  return appSections.find(
    (section) =>
      section.href !== "/app" && (path === section.href || path.startsWith(`${section.href}/`)),
  )?.href;
}

export function AppNavigationLinks({ current }: { current?: AppSectionHref }): ReactNode {
  return (
    <nav aria-label="Team workspace" className="space-y-0.5">
      {appSections.map((section) => {
        const isCurrent = section.href === current;
        const Icon = section.icon;
        return (
          <a
            aria-current={isCurrent ? "page" : undefined}
            className={cn(
              "group flex min-h-10 items-center gap-3 rounded-xl px-3 text-[0.9375rem] font-medium transition-colors",
              isCurrent
                ? "bg-sidebar-accent text-sidebar-accent-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            href={section.href}
            key={section.href}
          >
            <Icon
              aria-hidden="true"
              className={cn(
                "size-[1.125rem] shrink-0",
                isCurrent ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
              )}
              strokeWidth={isCurrent ? 2.25 : 1.9}
            />
            <span>{section.label}</span>
          </a>
        );
      })}
    </nav>
  );
}

export function AppTabBarLinks({ current }: { current?: AppSectionHref }): ReactNode {
  return (
    <nav aria-label="Team workspace" className="grid grid-cols-5">
      {appSections
        .filter((section) => section.inTabBar)
        .map((section) => {
          const isCurrent = section.href === current;
          const Icon = section.icon;
          return (
            <a
              aria-current={isCurrent ? "page" : undefined}
              className={cn(
                "flex min-h-14 flex-col items-center justify-center gap-1 text-[0.6875rem] font-semibold",
                isCurrent ? "text-primary" : "text-muted-foreground",
              )}
              href={section.href}
              key={section.href}
            >
              <span
                className={cn(
                  "grid h-7 w-12 place-items-center rounded-full transition-colors",
                  isCurrent && "bg-sidebar-accent",
                )}
              >
                <Icon aria-hidden="true" className="size-5" strokeWidth={isCurrent ? 2.25 : 1.9} />
              </span>
              <span>{section.label}</span>
            </a>
          );
        })}
    </nav>
  );
}
