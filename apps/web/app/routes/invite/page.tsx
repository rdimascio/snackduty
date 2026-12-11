import type { ReactNode } from "react";

import type { Context, PageDef } from "@lesto/web";
import { Smartphone } from "lucide-react";

import { BrandMark } from "../../components/brand";
import { cardClass } from "../../components/ui/styles";
import InviteLanding from "../../islands/invite-landing";
import { appServices } from "../../lib/server/app-services";
import { authenticatedAdult } from "../../lib/server/identity";
import { cn } from "../../lib/utils";

type InviteData =
  | { readonly state: "app-only" }
  | { readonly state: "in-browser"; readonly signedIn: boolean };

/**
 * The invitation landing page — deliberately the THINNEST loader in the app.
 *
 * The invitation's bearer token travels in the URL FRAGMENT (`/invite#<token>`,
 * see `lib/server/invitations.ts`'s `inviteUrlFor`), which no browser ever sends
 * to any server. So this loader CANNOT see the token, by construction, and that
 * is the point: the credential can never be written to an access log, a proxy
 * or CDN record, a `Referer`, or an `http.path` span attribute. Preview,
 * accepted, and invalid are therefore resolved in the browser by the landing
 * island, which POSTs the token to `/api/invitations/preview` in a body.
 *
 * What is still resolvable server-side, and all this loader answers:
 *
 *   - no registered services (the DB-less edge Worker) → the "open this link
 *     in the app" state — the shell degrades, it never guesses;
 *   - otherwise, whether a session exists, which chooses between the Accept
 *     button and the sign-in affordance once the island has a preview.
 */
const load = async (c: Context<"/invite">): Promise<InviteData> => {
  const services = appServices(c);
  if (services === undefined) return { state: "app-only" };

  const identity = await authenticatedAdult(services.db, services.sessions, c.header("cookie"));

  return { state: "in-browser", signedIn: identity !== undefined };
};

function InviteShell({ children }: { children: ReactNode }): ReactNode {
  return (
    <main
      className="flex min-h-dvh flex-col items-center justify-center px-4 py-12 sm:py-16"
      id="main-content"
      tabIndex={-1}
    >
      <div className="w-full max-w-sm">
        <a aria-label="Snackday home" className="mx-auto block w-fit rounded-xl" href="/">
          <BrandMark className="size-12" />
        </a>
        <div className={cn(cardClass, "mt-7 p-5 sm:p-6")}>{children}</div>
        <p className="mt-6 text-center text-[0.8125rem] leading-5 text-muted-foreground">
          Snackday keeps a youth team&apos;s schedule, RSVPs and duties in one place.
        </p>
      </div>
    </main>
  );
}

function AppOnly(): ReactNode {
  return (
    <div className="text-center">
      <span className="mx-auto grid size-12 place-items-center rounded-full bg-secondary text-secondary-foreground">
        <Smartphone aria-hidden="true" className="size-6" strokeWidth={1.9} />
      </span>
      <h1 className="mt-4 font-display text-xl font-bold tracking-tight">
        Open this link in the app
      </h1>
      <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted-foreground">
        This invitation can&apos;t be shown here. Open the link in the Snackday app to see it.
      </p>
    </div>
  );
}

function InvitePage(data: InviteData): ReactNode {
  if (data.state === "app-only") {
    return (
      <InviteShell>
        <AppOnly />
      </InviteShell>
    );
  }

  return (
    <InviteShell>
      <InviteLanding signedIn={data.signedIn} />
      {/* The one page whose content NO server can render: the fragment that
          decides it is only ever readable by script. Say so plainly rather
          than leaving a scripting-disabled visitor at a blank panel. */}
      <noscript>
        <p className="mt-4 text-center text-sm text-muted-foreground">
          This invitation is read in your browser, so it needs JavaScript. Turn it on and reload, or
          open the link in the Snackday app.
        </p>
      </noscript>
    </InviteShell>
  );
}

const page: PageDef<"/invite", InviteData> = {
  component: InvitePage,
  load,
  metadata: () => ({
    title: "You're invited — Snackday",
    description: "Accept your invitation to join a team on Snackday.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
