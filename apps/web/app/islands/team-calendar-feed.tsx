import type { ReactNode } from "react";
import { useState } from "react";

import { defineIsland } from "@lesto/ui";

import { buttonClass, cardClass, noticeClass, pillClass } from "../components/ui/styles";
import { cn } from "../lib/utils";
import { absoluteUrl, CopyField } from "../team/copy-field";
import { browserFetcher, createCalendarFeed, revokeCalendarFeed } from "../team/team-actions";

type CalendarFeedProps = {
  readonly teamId: string;
  readonly active: boolean;
  readonly quiet?: boolean;
};

function statusLine(active: boolean): string {
  return active
    ? "Your private feed link is active. Snackday shows a link only once, when you create it."
    : "You have no calendar feed for this team.";
}

const SUBSCRIBE_STEPS = [
  "Create a feed link, then copy it.",
  "In Apple Calendar, choose File, then New Calendar Subscription. In Google Calendar, choose Other calendars, then From URL.",
  "Paste the link. Your calendar app checks it for changes.",
] as const;

function SubscribeSteps(): ReactNode {
  return (
    <ol aria-label="How to subscribe" className="space-y-3">
      {SUBSCRIBE_STEPS.map((step, index) => (
        <li className="flex gap-3 text-sm leading-6" key={step}>
          <span
            aria-hidden="true"
            className="grid size-6 shrink-0 place-items-center rounded-full bg-accent text-xs font-bold text-accent-foreground tabular-nums"
          >
            {index + 1}
          </span>
          <span className="pt-px">{step}</span>
        </li>
      ))}
    </ol>
  );
}

function FeedState({ active, children }: { active: boolean; children: ReactNode }): ReactNode {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
      {children}
      <span className={pillClass(active ? "green" : "neutral", "shrink-0")}>
        {active ? "Active" : "No link"}
      </span>
    </div>
  );
}

function TeamCalendarFeed({
  teamId,
  active: initial,
  quiet = false,
}: CalendarFeedProps): ReactNode {
  const [active, setActive] = useState(initial);
  const [link, setLink] = useState<string | undefined>();
  const [pending, setPending] = useState<"create" | "revoke" | undefined>();
  const [error, setError] = useState<string | undefined>();

  async function create(): Promise<void> {
    setPending("create");
    setError(undefined);
    const result = await createCalendarFeed(browserFetcher, teamId);
    setPending(undefined);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setActive(true);
    setLink(absoluteUrl(result.value.path));
  }

  async function revoke(): Promise<void> {
    setPending("revoke");
    setError(undefined);
    const result = await revokeCalendarFeed(browserFetcher, teamId);
    setPending(undefined);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setActive(false);
    setLink(undefined);
  }

  return (
    <div className={cn(cardClass, "p-4 sm:p-5")}>
      <SubscribeSteps />
      <div className="mt-5 space-y-4 border-t border-border pt-5">
        <FeedState active={active}>
          <p className="min-w-0 flex-1 text-sm font-medium" role="status">
            {link === undefined ? statusLine(active) : "Your new feed link is ready. Copy it now."}
          </p>
        </FeedState>
        {link === undefined ? null : <CopyField label="Calendar feed link" value={link} />}
        {error === undefined ? null : (
          <p className={noticeClass.error} role="alert">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            className={buttonClass(active || quiet ? "secondary" : "primary")}
            disabled={pending !== undefined}
            onClick={() => void create()}
            type="button"
          >
            {pending === "create" ? "Creating…" : active ? "Create a new link" : "Create feed link"}
          </button>
          {active ? (
            <button
              className={buttonClass("danger")}
              disabled={pending !== undefined}
              onClick={() => void revoke()}
              type="button"
            >
              {pending === "revoke" ? "Revoking…" : "Revoke feed"}
            </button>
          ) : null}
        </div>
        {active ? (
          <p className="text-[0.8125rem] text-muted-foreground">
            A new link replaces the old one. The old link stops working.
          </p>
        ) : null}
      </div>
    </div>
  );
}

function TeamCalendarFeedFallback({ active }: CalendarFeedProps): ReactNode {
  return (
    <div className={cn(cardClass, "p-4 sm:p-5")}>
      <SubscribeSteps />
      <div className="mt-5 border-t border-border pt-5">
        <FeedState active={active}>
          <p className="min-w-0 flex-1 text-sm font-medium" role="status">
            {statusLine(active)}
          </p>
        </FeedState>
      </div>
    </div>
  );
}

export default defineIsland({
  component: TeamCalendarFeed,
  fallback: TeamCalendarFeedFallback,
  name: "TeamCalendarFeed",
});
