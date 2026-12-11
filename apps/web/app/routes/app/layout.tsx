import type { ReactNode } from "react";

import { CircleUserRound } from "lucide-react";

import { Brand } from "../../components/brand";
import TeamNavigation from "../../islands/team-navigation";
import { ACCOUNT_HREF } from "../../team/navigation";

function MobileTopBar(): ReactNode {
  return (
    <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border bg-card/90 px-4 backdrop-blur-md lg:hidden">
      <a aria-label="Snackday home" className="rounded-lg" href="/app">
        <Brand />
      </a>
      <a
        aria-label="Account"
        className="grid size-10 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
        href={ACCOUNT_HREF}
      >
        <CircleUserRound aria-hidden="true" className="size-6" strokeWidth={1.9} />
      </a>
    </header>
  );
}

function MobileTabBar(): ReactNode {
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md lg:hidden">
      <TeamNavigation variant="tabs" />
    </div>
  );
}

function Sidebar(): ReactNode {
  return (
    <aside className="sticky top-0 hidden h-dvh flex-col border-r border-sidebar-border bg-sidebar px-4 py-5 lg:flex">
      <a aria-label="Snackday home" className="rounded-lg px-2" href="/app">
        <Brand />
      </a>
      <div className="mt-8">
        <TeamNavigation variant="sidebar" />
      </div>
    </aside>
  );
}

export default function AppLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="min-h-dvh bg-background lg:grid lg:grid-cols-[15.5rem_minmax(0,1fr)]">
      <Sidebar />
      <div className="min-w-0">
        <MobileTopBar />
        {/* Identity owns the future app/middleware.ts guard. This shell is not an authorization boundary. */}
        <main
          className="mx-auto w-full max-w-4xl px-4 pb-28 pt-6 sm:px-6 lg:px-10 lg:pb-16 lg:pt-10"
          id="main-content"
          tabIndex={-1}
        >
          {children}
        </main>
      </div>
      <MobileTabBar />
    </div>
  );
}
