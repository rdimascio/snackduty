import type { FormEvent, ReactNode } from "react";
import { useEffect, useState } from "react";

import { defineIsland } from "@lesto/ui";

import { CircleAlert, MailCheck } from "lucide-react";

import {
  buttonClass,
  fieldClass,
  hintClass,
  labelClass,
  noticeClass,
} from "../components/ui/styles";
import { cn } from "../lib/utils";

type SignInState =
  | { readonly status: "loading" }
  | { readonly status: "request" }
  | { readonly status: "sent"; readonly email: string }
  | { readonly status: "confirm"; readonly token: string; readonly email: string }
  | { readonly status: "invalid" };

const jsonPost = {
  credentials: "same-origin",
  headers: { "Content-Type": "application/json" },
  method: "POST",
} as const;

const SIGN_IN_PATH = "/sign-in";
const LOADING_CLASS = "grid min-h-36 place-items-center text-sm text-muted-foreground";
const SIGNED_IN_DESTINATION = "/app";

async function postJson(path: string, body: unknown): Promise<Response | undefined> {
  try {
    return await fetch(path, { ...jsonPost, body: JSON.stringify(body) });
  } catch {
    return undefined;
  }
}

async function previewToken(token: string): Promise<SignInState> {
  const response = await postJson("/api/auth/email/preview", { token });
  if (response?.ok !== true) return { status: "invalid" };
  const body = (await response.json()) as { email: string };
  return { status: "confirm", token, email: body.email };
}

function RequestForm({ onSent }: { onSent: (email: string) => void }): ReactNode {
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFailure(undefined);
    setPending(true);
    const trimmedEmail = email.trim();
    const response = await postJson("/api/auth/email/start", { email: trimmedEmail });
    setPending(false);
    if (response?.ok === true) {
      onSent(trimmedEmail);
      return;
    }
    setFailure("We could not send the email. Check the address and try again in a minute.");
  }

  return (
    <form
      aria-label="Sign in with email"
      className="grid gap-4"
      onSubmit={(event) => void submit(event)}
    >
      <label className={labelClass}>
        Email
        <input
          autoComplete="email"
          className={fieldClass}
          name="email"
          onChange={(event) => setEmail(event.currentTarget.value)}
          placeholder="you@example.com"
          required
          type="email"
          value={email}
        />
      </label>
      {failure === undefined ? null : (
        <p className={noticeClass.error} role="alert">
          {failure}
        </p>
      )}
      <button className={buttonClass("primary", "md", "w-full")} disabled={pending} type="submit">
        {pending ? "Sending…" : "Email me a sign-in link"}
      </button>
    </form>
  );
}

/**
 * The link never signs anyone in by itself. The person holding it sees which
 * account it opens, gives adult consent and clicks. A link someone else sent
 * for their own account therefore cannot silently swap this browser's session.
 */
function ConfirmForm({
  email,
  onInvalid,
  token,
}: {
  email: string;
  onInvalid: () => void;
  token: string;
}): ReactNode {
  const [displayName, setDisplayName] = useState("");
  const [adult, setAdult] = useState(false);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    const name = displayName.trim();
    const response = await postJson("/api/auth/email/verify", {
      token,
      ...(name === "" ? {} : { displayName: name }),
      adultConsent: true,
    });
    if (response?.ok === true) {
      window.location.assign(SIGNED_IN_DESTINATION);
      return;
    }
    setPending(false);
    onInvalid();
  }

  return (
    <form
      aria-label="Confirm sign-in"
      className="grid gap-4"
      onSubmit={(event) => void submit(event)}
    >
      <div className="rounded-xl bg-muted px-3.5 py-3 text-center">
        <p className="text-[0.9375rem]">
          Sign in as <strong className="break-all font-semibold">{email}</strong>?
        </p>
        <p className="mt-1 text-[0.8125rem] text-muted-foreground">
          If this is not your email address, close this page.
        </p>
      </div>
      <label className={labelClass}>
        Your name (first sign-in only)
        <input
          autoComplete="name"
          className={fieldClass}
          maxLength={200}
          name="displayName"
          onChange={(event) => setDisplayName(event.currentTarget.value)}
          value={displayName}
        />
      </label>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-input px-3.5 text-sm font-medium has-checked:border-primary has-checked:bg-accent">
        <input
          checked={adult}
          className="size-4.5 shrink-0 accent-primary"
          name="adultConsent"
          onChange={(event) => setAdult(event.currentTarget.checked)}
          required
          type="checkbox"
        />
        I am an adult (18 or older).
      </label>
      <button className={buttonClass("primary", "md", "w-full")} disabled={pending} type="submit">
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

/**
 * The sign-in link carries its token in the URL FRAGMENT, which no browser
 * sends to a server. The island reads it once, removes it from the address bar
 * and history, and sends it only in POST bodies. A link scanner that fetches
 * the URL therefore cannot use up the link.
 */
function EmailSignIn(): ReactNode {
  const [state, setState] = useState<SignInState>({ status: "loading" });
  const showSent = (email: string) => setState({ status: "sent", email });

  useEffect(() => {
    const token = window.location.hash.slice(1);
    window.history.replaceState(null, "", SIGN_IN_PATH);
    if (token === "") {
      setState({ status: "request" });
      return;
    }
    void previewToken(token).then(setState);
  }, []);

  if (state.status === "loading") {
    return (
      <p aria-live="polite" className={LOADING_CLASS}>
        Loading…
      </p>
    );
  }
  if (state.status === "confirm") {
    return (
      <ConfirmForm
        email={state.email}
        onInvalid={() => setState({ status: "invalid" })}
        token={state.token}
      />
    );
  }
  if (state.status === "invalid") {
    return (
      <div className="grid gap-5">
        <div className={cn(noticeClass.error, "flex items-start gap-2.5")} role="alert">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2} />
          <div>
            <h2 className="font-semibold">This sign-in link is not valid</h2>
            <p className="mt-0.5 font-normal">
              It may have been used already or expired. Ask for a new link below.
            </p>
          </div>
        </div>
        <RequestForm onSent={showSent} />
      </div>
    );
  }
  if (state.status === "sent") {
    return (
      <div className="text-center" role="status">
        <span className="mx-auto grid size-12 place-items-center rounded-full bg-accent text-accent-foreground">
          <MailCheck aria-hidden="true" className="size-6" strokeWidth={1.9} />
        </span>
        <h2 className="mt-4 text-[1.0625rem] font-semibold">Check your email</h2>
        <p className="mt-1 text-[0.9375rem] leading-6 text-muted-foreground">
          {`If ${state.email} can receive email, a sign-in link is on its way.`}
        </p>
        <p className={cn(hintClass, "mt-4")}>The link works once and expires soon.</p>
      </div>
    );
  }

  return <RequestForm onSent={showSent} />;
}

function EmailSignInFallback(): ReactNode {
  return (
    <p aria-live="polite" className={LOADING_CLASS}>
      Loading…
    </p>
  );
}

export default defineIsland({
  component: EmailSignIn,
  fallback: EmailSignInFallback,
  name: "EmailSignIn",
});
