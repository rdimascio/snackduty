import type { ReactNode } from "react";
import { useState } from "react";

import { defineIsland } from "@lesto/ui";

import { Avatar } from "../components/ui/avatar";
import { buttonClass, cardClass, noticeClass, pillClass } from "../components/ui/styles";
import { cn } from "../lib/utils";

export interface DevSignInPersona {
  readonly key: string;
  readonly displayName: string;
  readonly email: string;
  readonly role: string;
  readonly can: string;
}

export type DevSignInProps = {
  readonly personas: readonly DevSignInPersona[];
  readonly currentPersonaKey?: string;
};

type SignInStatus =
  | { readonly state: "idle" }
  | { readonly state: "working"; readonly key: string }
  | { readonly state: "failed"; readonly key: string };

const SIGN_IN_FAILED = "Sign-in failed. Check that the seed ran, then try again.";

export async function signInAsPersona(key: string): Promise<boolean> {
  const response = await fetch("/api/dev/sign-in", {
    body: JSON.stringify({ persona: key }),
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  return response.ok;
}

function PersonaList({
  currentPersonaKey,
  disabled,
  onSignIn,
  personas,
  status,
}: DevSignInProps & {
  readonly disabled: boolean;
  readonly onSignIn?: (key: string) => void;
  readonly status: SignInStatus;
}): ReactNode {
  return (
    <ul aria-label="Seeded roles" className={cn(cardClass, "divide-y divide-border")}>
      {personas.map((persona) => {
        const current = persona.key === currentPersonaKey;
        return (
          <li
            className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:gap-4 sm:p-5"
            key={persona.key}
          >
            <div className="flex min-w-0 flex-1 gap-3">
              <Avatar name={persona.displayName} />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="text-[0.9375rem] font-semibold">{persona.displayName}</span>
                  {current ? <span className={pillClass("sun")}>You</span> : null}
                </p>
                <p className="text-[0.8125rem] font-medium text-foreground/80">{persona.role}</p>
                <p className="mt-1 text-sm leading-5 text-muted-foreground">{persona.can}</p>
                <p className="mt-1.5 break-words text-xs text-muted-foreground">
                  {persona.email} · persona{" "}
                  <code className="whitespace-nowrap rounded bg-muted px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
                    {persona.key}
                  </code>
                </p>
                {status.state === "failed" && status.key === persona.key ? (
                  <p className={cn(noticeClass.error, "mt-2")} role="alert">
                    {SIGN_IN_FAILED}
                  </p>
                ) : null}
              </div>
            </div>
            <button
              aria-current={current ? "true" : undefined}
              className={buttonClass(
                current ? "primary" : "secondary",
                "sm",
                "w-full shrink-0 sm:w-auto",
              )}
              data-persona={persona.key}
              disabled={disabled}
              onClick={onSignIn === undefined ? undefined : () => onSignIn(persona.key)}
              type="button"
            >
              {status.state === "working" && status.key === persona.key
                ? "Signing in…"
                : `Sign in as ${persona.displayName}`}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function DevSignIn(props: DevSignInProps): ReactNode {
  const [status, setStatus] = useState<SignInStatus>({ state: "idle" });

  const signIn = async (key: string) => {
    setStatus({ state: "working", key });
    const signedIn = await signInAsPersona(key).catch(() => false);
    if (signedIn) {
      window.location.assign("/app");
      return;
    }
    setStatus({ state: "failed", key });
  };

  return (
    <PersonaList
      {...props}
      disabled={status.state === "working"}
      onSignIn={(key) => void signIn(key)}
      status={status}
    />
  );
}

function DevSignInFallback(props: DevSignInProps): ReactNode {
  return <PersonaList {...props} disabled status={{ state: "idle" }} />;
}

export default defineIsland({
  component: DevSignIn,
  fallback: DevSignInFallback,
  name: "DevSignIn",
});
