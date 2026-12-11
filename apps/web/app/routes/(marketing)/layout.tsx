import type { ReactNode } from "react";

import { Menu } from "lucide-react";

import { Brand } from "../../components/brand";
import { ButtonLink } from "../../components/ui/button";

const navigation = [
  { href: "/", label: "Home" },
  { href: "/features", label: "Features" },
  { href: "/privacy", label: "Privacy" },
] as const;

const footerLinks = [
  { href: "/features", label: "Features" },
  { href: "/privacy", label: "Privacy" },
  { href: "/sign-in", label: "Sign in" },
] as const;

const SITE_GUTTER = "px-4 sm:px-6 lg:px-10";

export default function MarketingLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <header className="sticky top-0 z-30 border-b border-border/70 bg-background/90 backdrop-blur-md">
        <div className={`mx-auto flex h-16 max-w-6xl items-center justify-between ${SITE_GUTTER}`}>
          <a aria-label="Snackday home" className="rounded-lg" href="/">
            <Brand />
          </a>
          <nav aria-label="Primary" className="hidden items-center gap-1 sm:flex">
            {navigation.map((item) => (
              <ButtonLink href={item.href} key={item.href} size="sm" variant="ghost">
                {item.label}
              </ButtonLink>
            ))}
            <ButtonLink className="ml-2" href="/app" size="sm" variant="secondary">
              Open Snackday
            </ButtonLink>
          </nav>
          <details className="group relative sm:hidden">
            <summary className="grid size-11 cursor-pointer list-none place-items-center rounded-xl border border-input bg-card text-foreground shadow-card">
              <Menu aria-hidden="true" className="size-5" strokeWidth={1.9} />
              <span className="sr-only">Menu</span>
            </summary>
            <nav
              aria-label="Mobile primary"
              className="absolute right-0 top-13 z-20 flex w-60 flex-col gap-1 rounded-2xl border border-border bg-card p-2 shadow-card"
            >
              {navigation.map((item) => (
                <ButtonLink
                  className="justify-start"
                  href={item.href}
                  key={item.href}
                  variant="ghost"
                >
                  {item.label}
                </ButtonLink>
              ))}
              <ButtonLink className="mt-1" href="/app" variant="secondary">
                Open Snackday
              </ButtonLink>
            </nav>
          </details>
        </div>
      </header>
      <main className="flex-1" id="main-content" tabIndex={-1}>
        {children}
      </main>
      <footer className="border-t border-border bg-card">
        <div
          className={`mx-auto flex max-w-6xl flex-col gap-6 py-10 sm:flex-row sm:items-center sm:justify-between ${SITE_GUTTER}`}
        >
          <div>
            <Brand className="text-foreground" />
            <p className="mt-2 text-sm text-muted-foreground">
              Built for the families who make youth sports happen.
            </p>
          </div>
          <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
            {footerLinks.map((item) => (
              <a
                className="font-medium text-muted-foreground transition-colors hover:text-foreground"
                href={item.href}
                key={item.href}
              >
                {item.label}
              </a>
            ))}
          </nav>
        </div>
      </footer>
    </div>
  );
}
