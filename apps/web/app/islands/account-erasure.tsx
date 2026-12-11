import type { FormEvent, ReactNode } from "react";
import { useState } from "react";

import { defineIsland } from "@lesto/ui";
import { TriangleAlert } from "lucide-react";

import type { ManagedChild } from "../account/account-data";
import { accountEraseFailure } from "../account/account-erase-failure";
import type { BlockedAccountErase } from "../account/account-erase-failure";
import { Avatar } from "../components/ui/avatar";
import {
  buttonClass,
  cardClass,
  fieldClass,
  labelClass,
  noticeClass,
} from "../components/ui/styles";
import { cn } from "../lib/utils";

const jsonPost = {
  credentials: "same-origin",
  headers: { "Content-Type": "application/json" },
  method: "POST",
} as const;

async function postJson(path: string, body: unknown): Promise<Response | undefined> {
  try {
    return await fetch(path, { ...jsonPost, body: JSON.stringify(body) });
  } catch {
    return undefined;
  }
}

const NAME_MISMATCH = 422;
const SELF_GRANTED_GUARDIAN = 403;
const ON_SEVERAL_TEAMS = 409;

function eraseChildFailure(status: number | undefined, name: string): string {
  if (status === NAME_MISMATCH) return `Type ${name} exactly as shown.`;
  if (status === ON_SEVERAL_TEAMS) {
    return `${name} is on more than one team, so we erase their data by hand. Email privacy@snackduty.com.`;
  }
  if (status === SELF_GRANTED_GUARDIAN) {
    return `You added yourself as ${name}'s guardian, so you cannot erase their data. Ask a guardian another adult invited.`;
  }
  return "We could not erase this data. Try again in a minute.";
}

function EraseChild({ child }: { child: ManagedChild }): ReactNode {
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setFailure(undefined);
    const response = await postJson(`/api/participants/${child.participantId}/erase`, {
      confirmName: typed,
    });
    if (response?.ok === true) {
      window.location.reload();
      return;
    }
    setPending(false);
    setFailure(eraseChildFailure(response?.status, child.name));
  }

  return (
    <form
      aria-label={`Erase ${child.name}`}
      className={cn(cardClass, "p-4 sm:p-5")}
      onSubmit={(event) => void submit(event)}
    >
      <div className="flex items-center gap-3">
        <Avatar name={child.name} />
        <p className="text-[1.0625rem] font-semibold">{child.name}</p>
      </div>
      <p className="mt-3 text-sm leading-6 text-muted-foreground">
        This removes {child.name} from every team, with their birth date, attendance, RSVPs, lesson
        answers and skill ratings. Other guardians lose access too. It cannot be undone.
      </p>
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className={cn(labelClass, "min-w-0 flex-1")}>
          Type {child.name} to confirm
          <input
            autoComplete="off"
            className={fieldClass}
            name="confirmName"
            onChange={(event) => setTyped(event.currentTarget.value)}
            required
            value={typed}
          />
        </label>
        <button
          className={buttonClass("danger", "md", "shrink-0")}
          disabled={pending}
          type="submit"
        >
          {pending ? "Erasing…" : `Erase ${child.name}'s data`}
        </button>
      </div>
      {failure === undefined ? null : (
        <p className={cn(noticeClass.error, "mt-3")} role="alert">
          {failure}
        </p>
      )}
    </form>
  );
}

function EraseAccount({ confirmation }: { confirmation: string }): ReactNode {
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setFailure(undefined);
    const response = await postJson("/api/account/erase", { confirm: typed });
    if (response?.ok === true) {
      window.location.assign("/");
      return;
    }
    setPending(false);
    setFailure(
      response?.status === 409
        ? accountEraseFailure((await response.json()) as BlockedAccountErase)
        : `Type "${confirmation}" exactly as shown.`,
    );
  }

  return (
    <form
      aria-label="Erase my account"
      className={cn(cardClass, "border-danger/30 p-4 sm:p-5")}
      onSubmit={(event) => void submit(event)}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="grid size-9 shrink-0 place-items-center rounded-full bg-danger-soft text-danger"
        >
          <TriangleAlert className="size-4" strokeWidth={1.9} />
        </span>
        <p className="text-sm leading-6 text-muted-foreground">
          This removes your name, email addresses, sign-in methods, calendar feeds and team access,
          and signs you out everywhere. Duties you claimed open up again. It cannot be undone.
        </p>
      </div>
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className={cn(labelClass, "min-w-0 flex-1")}>
          Type &quot;{confirmation}&quot; to confirm
          <input
            autoComplete="off"
            className={fieldClass}
            name="confirm"
            onChange={(event) => setTyped(event.currentTarget.value)}
            required
            value={typed}
          />
        </label>
        <button
          className={buttonClass("danger", "md", "shrink-0")}
          disabled={pending}
          type="submit"
        >
          {pending ? "Erasing…" : "Erase my account"}
        </button>
      </div>
      {failure === undefined ? null : (
        <p className={cn(noticeClass.error, "mt-3")} role="alert">
          {failure}
        </p>
      )}
    </form>
  );
}

/**
 * `confirmation` comes from the server page: importing it from the domain
 * package here would pull zod into the browser bundle, and zod compiles with
 * eval, which the Content-Security-Policy blocks.
 */
function AccountErasure({
  confirmation,
  managed,
}: {
  confirmation: string;
  managed: readonly ManagedChild[];
}): ReactNode {
  return (
    <div className="space-y-10">
      <section aria-labelledby="children-heading">
        <h2 className="font-display text-lg font-bold tracking-tight" id="children-heading">
          Your children&apos;s data
        </h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          Erase the data of a child you manage.
        </p>
        <div className="mt-4 space-y-3">
          {managed.length === 0 ? (
            <p className={cn(cardClass, "p-4 text-sm text-muted-foreground sm:p-5")}>
              You do not manage any child&apos;s data.
            </p>
          ) : (
            managed.map((child) => <EraseChild child={child} key={child.participantId} />)
          )}
        </div>
      </section>
      <section aria-labelledby="account-heading">
        <h2 className="font-display text-lg font-bold tracking-tight" id="account-heading">
          Erase your account
        </h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          Erase your own account and sign out everywhere.
        </p>
        <div className="mt-4">
          <EraseAccount confirmation={confirmation} />
        </div>
      </section>
    </div>
  );
}

function AccountErasureFallback(): ReactNode {
  return (
    <p aria-live="polite" className="text-sm text-muted-foreground">
      Loading…
    </p>
  );
}

export default defineIsland({
  component: AccountErasure,
  fallback: AccountErasureFallback,
  name: "AccountErasure",
});
