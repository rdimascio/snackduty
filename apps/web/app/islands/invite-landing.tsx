import type { ReactNode } from "react";
import { useEffect, useState } from "react";

import { defineIsland } from "@lesto/ui";
import type { LucideIcon } from "lucide-react";
import { CircleCheck, Link2Off, Unlink } from "lucide-react";

import { Avatar } from "../components/ui/avatar";
import { ButtonLink } from "../components/ui/button";
import { buttonClass, noticeClass, pillClass } from "../components/ui/styles";
import { cn } from "../lib/utils";

/**
 * What the invitation resolved to. Every one of these is decided IN THE
 * BROWSER, because the credential that decides them never reaches the server as
 * part of a URL — see `lib/server/invitations.ts`'s `inviteUrlFor`.
 */
type Landing =
  | { readonly status: "resolving" }
  | { readonly status: "no-token" }
  | {
      readonly status: "preview";
      readonly teamName: string;
      readonly inviterDisplayName: string;
      readonly invitedRole: string;
    }
  | {
      readonly status: "accepted";
      readonly teamName: string;
      readonly grantedRole: string;
    }
  | { readonly status: "invalid" };

/** The two 200 shapes `POST /api/invitations/preview` answers with. */
type PreviewResponse =
  | {
      state: "preview";
      teamName: string;
      inviterDisplayName: string;
      invitedRole: string;
    }
  | { state: "accepted"; teamName: string; grantedRole: string };

// `membership.role` is the role the server GRANTED — which is not always the
// role the invitation asked for (an owner who accepts a later adult invitation
// keeps `owner`). The invitation's own role is never rendered: what the person
// now holds is.
interface AcceptResponse {
  membership: { role: string };
  team: { name: string };
}

function roleDescription(role: string): string {
  if (role === "owner") return "an owner";
  return role === "coach" ? "a co-coach" : "an adult member";
}

function roleTitle(role: string): string {
  if (role === "owner") return "Owner";
  return role === "coach" ? "Co-coach" : "Adult member";
}

const UNAUTHENTICATED = 401;

const jsonPost = {
  credentials: "same-origin",
  headers: { "Content-Type": "application/json" },
  method: "POST",
} as const;

/**
 * Resolve the token against the preview endpoint. Every failure — 404, 500,
 * offline — becomes the SAME generic invalid state: the page never distinguishes
 * why a link stopped working, mirroring the endpoint's own hiding 404.
 */
async function resolveToken(token: string): Promise<Landing> {
  try {
    const response = await fetch("/api/invitations/preview", {
      ...jsonPost,
      body: JSON.stringify({ token }),
    });
    if (!response.ok) return { status: "invalid" };
    const body = (await response.json()) as PreviewResponse;

    return body.state === "accepted"
      ? {
          status: "accepted",
          teamName: body.teamName,
          grantedRole: body.grantedRole,
        }
      : {
          status: "preview",
          teamName: body.teamName,
          inviterDisplayName: body.inviterDisplayName,
          invitedRole: body.invitedRole,
        };
  } catch {
    return { status: "invalid" };
  }
}

function Resolving(): ReactNode {
  return (
    <p
      aria-live="polite"
      className="grid min-h-44 place-items-center text-sm text-muted-foreground"
    >
      Checking your invitation…
    </p>
  );
}

function LinkProblem({
  description,
  icon: Icon,
  title,
}: {
  description: string;
  icon: LucideIcon;
  title: string;
}): ReactNode {
  return (
    <div className="text-center">
      <span className="mx-auto grid size-12 place-items-center rounded-full bg-warning-soft text-warning">
        <Icon aria-hidden="true" className="size-6" strokeWidth={1.9} />
      </span>
      <h1 className="mt-4 font-display text-xl font-bold tracking-tight">{title}</h1>
      <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted-foreground">{description}</p>
    </div>
  );
}

function Invalid(): ReactNode {
  return (
    <LinkProblem
      description="It may have been used, replaced, or expired. Ask the person who invited you to send a fresh link."
      icon={Link2Off}
      title="This invite link isn't valid"
    />
  );
}

/**
 * The FRAGMENT-STRIPPED state, and the reason the empty fragment is handled
 * separately at all: some mail clients and link scanners rewrite a URL and drop
 * everything after the `#`. That would otherwise look exactly like a dead link,
 * with nobody able to tell the difference. Naming it makes the failure
 * observable — and recoverable, because a resend mints a fresh link.
 */
function NoToken(): ReactNode {
  return (
    <LinkProblem
      description="Some email apps trim the end of a link. Ask the person who invited you to send a fresh one, and open it directly."
      icon={Unlink}
      title="This link didn't carry its code"
    />
  );
}

function Accepted({ grantedRole, teamName }: { grantedRole: string; teamName: string }): ReactNode {
  return (
    <div className="text-center">
      <span className="mx-auto grid size-12 place-items-center rounded-full bg-success-soft text-success">
        <CircleCheck aria-hidden="true" className="size-6" strokeWidth={2} />
      </span>
      <p className="mt-4 text-sm font-semibold text-success">Invitation accepted</p>
      <h1 className="mt-1 break-words font-display text-[1.75rem] font-bold leading-tight tracking-tight">
        You&apos;re on {teamName}
      </h1>
      <p className="mt-1.5 text-[0.9375rem] text-muted-foreground">
        You joined as {roleDescription(grantedRole)}.
      </p>
      <ButtonLink className="mt-6 w-full" href="/app">
        Go to your team overview
      </ButtonLink>
    </div>
  );
}

const actionClassName = buttonClass("primary", "md", "w-full cursor-pointer");

/**
 * The whole client-resolved invitation landing.
 *
 * The credential arrives in the URL FRAGMENT, which the browser never sends to
 * any server. This island reads it once, immediately replaces the history entry
 * with a bare `/invite` so the token leaves the URL bar (and anything that later
 * reads `document.URL`, `location.href`, or a `Referer`), and thereafter passes
 * it only in POST request bodies. It lives in ONE island rather than three
 * because the token is state, not a prop: a server loader cannot see it, and an
 * island that re-entered through a page reload would find the fragment already
 * gone. A signed-out visitor signs in by email link in a new tab while this
 * island keeps the token, then accepts here; this surface never invokes dev auth.
 *
 * `signedIn` is the only thing the server loader could still resolve, and it
 * chooses which affordance a valid preview offers.
 */
function InviteLanding({ signedIn: sessionAtLoad }: { signedIn: boolean }): ReactNode {
  const [token, setToken] = useState("");
  const [landing, setLanding] = useState<Landing>({ status: "resolving" });
  const [pending, setPending] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);

  useEffect(() => {
    const fragment = window.location.hash.slice(1);
    // FIRST, before any await: the credential leaves the URL bar and this
    // history entry. A back button, a screenshot, a shared tab, and a later
    // `Referer` all see `/invite` and nothing else.
    window.history.replaceState(null, "", "/invite");

    if (fragment === "") {
      setLanding({ status: "no-token" });
      return;
    }
    setToken(fragment);
    void resolveToken(fragment).then(setLanding);
  }, []);

  async function accept(): Promise<void> {
    setPending(true);
    try {
      const response = await fetch("/api/invitations/accept", {
        ...jsonPost,
        body: JSON.stringify({ token }),
      });
      if (response.status === UNAUTHENTICATED) {
        setNeedsSignIn(true);
        return;
      }
      if (!response.ok) {
        setLanding({ status: "invalid" });
        return;
      }
      const body = (await response.json()) as AcceptResponse;
      setLanding({
        status: "accepted",
        teamName: body.team.name,
        grantedRole: body.membership.role,
      });
    } catch {
      setLanding({ status: "invalid" });
    } finally {
      setPending(false);
    }
  }

  /** What a valid preview offers: accept it, or get a session that can. */
  function affordance(): ReactNode {
    if (sessionAtLoad) {
      return (
        <button
          className={actionClassName}
          disabled={pending}
          onClick={() => void accept()}
          type="button"
        >
          {pending ? "Accepting…" : "Accept invitation"}
        </button>
      );
    }

    return (
      <>
        <p className="rounded-xl bg-muted px-3.5 py-3 text-left text-sm leading-5 text-muted-foreground">
          Sign in with the email address this invitation was sent to. Keep this page open, then come
          back and accept. Only the intended recipient can accept it.
        </p>
        <a
          className={buttonClass("secondary", "md", "w-full")}
          href="/sign-in"
          rel="noopener"
          target="_blank"
        >
          Sign in in a new tab
        </a>
        <button
          className={actionClassName}
          disabled={pending}
          onClick={() => void accept()}
          type="button"
        >
          {pending ? "Accepting…" : "I have signed in — accept invitation"}
        </button>
        {needsSignIn ? (
          <p className={cn(noticeClass.error, "w-full")} role="alert">
            You are not signed in yet. Open the sign-in link from your email first.
          </p>
        ) : null}
      </>
    );
  }

  if (landing.status === "resolving") return <Resolving />;
  if (landing.status === "no-token") return <NoToken />;
  if (landing.status === "invalid") return <Invalid />;
  if (landing.status === "accepted") {
    return <Accepted grantedRole={landing.grantedRole} teamName={landing.teamName} />;
  }

  return (
    <div className="text-center">
      <Avatar className="mx-auto" name={landing.teamName} size="lg" />
      <p className="mt-4 text-sm font-semibold text-primary">You&apos;re invited</p>
      <h1 className="mt-1 break-words font-display text-[1.75rem] font-bold leading-tight tracking-tight">
        {landing.teamName}
      </h1>
      <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted-foreground">
        {landing.inviterDisplayName} invited you to join as {roleDescription(landing.invitedRole)}.
      </p>
      <p className="mt-3">
        <span className={pillClass("sun")}>Role: {roleTitle(landing.invitedRole)}</span>
      </p>
      <div className="mt-6 flex flex-col items-center gap-3">{affordance()}</div>
    </div>
  );
}

/**
 * The server-rendered shell until hydration swaps in the live component. NOT
 * `ssr: true`: the server cannot resolve ANY of this island's states (it never
 * receives the fragment that decides them), and under the `preact` client
 * dialect the CLI's React server markup would mismatch on hydration
 * (ASSETS_DIALECT_SSR_MISMATCH) besides. The shell is the same calm line the
 * live component shows while it resolves.
 */
function LandingFallback(): ReactNode {
  return <Resolving />;
}

export default defineIsland({
  component: InviteLanding,
  fallback: LandingFallback,
  name: "InviteLanding",
});
