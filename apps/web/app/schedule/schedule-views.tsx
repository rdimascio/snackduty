import type { ReactNode } from "react";

import { Check, ChevronDown, ChevronRight, MapPin, UsersRound } from "lucide-react";

import { EmptyState } from "../components/states/empty-state";
import { ButtonLink } from "../components/ui/button";
import { DateTile } from "../components/ui/date-tile";
import { PageHeader, SectionHeading } from "../components/ui/page-header";
import { buttonClass, cardClass, pillClass } from "../components/ui/styles";
import type { PillTone } from "../components/ui/styles";
import { cn } from "../lib/utils";
import { countsSummary, dayLabel, kindLabel, scheduleHref } from "./format";
import type { ScheduleSelection } from "./format";
import type { DayGroup, DutyView, OccurrenceView, TeamOption } from "./schedule-data";

export type ScheduleFailureState =
  | "signed-out"
  | "no-team"
  | "not-found"
  | "forbidden"
  | "no-season"
  | "error";

const FAILURE_COPY: Record<
  ScheduleFailureState,
  { readonly title: string; readonly description: string }
> = {
  "signed-out": {
    title: "Signed out",
    description:
      "Team schedules are private to the team's signed-in adults. Sign in to see this schedule.",
  },
  "no-team": {
    title: "No team yet",
    description: "Create or join a team, and its schedule will appear here.",
  },
  "not-found": {
    title: "Schedule not found",
    description:
      "This team, season, or event does not exist, or your account cannot see it. Check the link or pick another team.",
  },
  forbidden: {
    title: "Coaches only",
    description:
      "Only the team owner and co-coaches can change the schedule. You can still see events and answer for your players.",
  },
  "no-season": {
    title: "No season yet",
    description:
      "This team has no active season. A coach adds a season, then its events appear here.",
  },
  error: {
    title: "Schedule unavailable",
    description: "Snackday could not load this schedule right now. Refresh the page to try again.",
  },
};

export function ScheduleIntro({
  eyebrow,
  title,
  lede,
  actions,
}: {
  eyebrow: string;
  title: string;
  lede?: string | undefined;
  actions?: ReactNode;
}): ReactNode {
  return <PageHeader actions={actions} context={eyebrow} description={lede} title={title} />;
}

export function ScheduleFailure({
  state,
  backHref,
}: {
  state: ScheduleFailureState;
  backHref?: string | undefined;
}): ReactNode {
  const copy = FAILURE_COPY[state];
  return (
    <div>
      <ScheduleIntro eyebrow="Schedule" title="Team schedule" />
      <div className="mt-8">
        <EmptyState
          action={
            backHref === undefined ? undefined : (
              <ButtonLink href={backHref} variant="secondary">
                Back to the schedule
              </ButtonLink>
            )
          }
          description={copy.description}
          title={copy.title}
        />
      </div>
    </div>
  );
}

export function ScopePicker({
  teams,
  current,
}: {
  teams: readonly TeamOption[];
  current: ScheduleSelection;
}): ReactNode {
  const options = teams.flatMap((team) => team.seasons.map((season) => ({ team, season })));
  if (options.length <= 1) return null;
  return (
    <details className={`${cardClass} group mt-5 px-4 py-3`}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-semibold">
        Change team or season
        <ChevronDown
          aria-hidden="true"
          className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
        />
      </summary>
      <ul aria-label="Teams and seasons" className="mt-3 grid gap-1 sm:grid-cols-2">
        {options.map(({ team, season }) => {
          const selected = team.id === current.teamId && season.id === current.seasonId;
          return (
            <li key={`${team.id}:${season.id}`}>
              <a
                aria-current={selected ? "page" : undefined}
                className="block rounded-lg px-3 py-2 text-sm hover:bg-muted aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-accent-foreground"
                href={scheduleHref("/app/schedule", { teamId: team.id, seasonId: season.id })}
              >
                {team.name} · {season.label}
              </a>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

const KIND_TONES: Record<string, PillTone> = { game: "game", practice: "green" };

export function KindBadge({ kind }: { kind: string }): ReactNode {
  return <span className={pillClass(KIND_TONES[kind] ?? "neutral")}>{kindLabel(kind)}</span>;
}

export function CancelledBadge(): ReactNode {
  return <span className={pillClass("red")}>Cancelled</span>;
}

function assigneeLabel(duty: DutyView): string {
  return duty.assigneeName === undefined || duty.assigneeName === ""
    ? "another adult"
    : duty.assigneeName;
}

export function DutyStatus({
  duties,
  dutiesHref,
  cancelled,
}: {
  duties: readonly DutyView[];
  dutiesHref: string;
  cancelled: boolean;
}): ReactNode {
  if (duties.length === 0) {
    return <p className="text-sm text-muted-foreground">No snack duty for this event.</p>;
  }
  return (
    <ul aria-label="Snack duty" className="flex flex-wrap gap-1.5">
      {duties.map((duty) => (
        <li
          className={cn(
            "inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1 text-[0.8125rem] leading-5",
            duty.status === "mine" && "bg-sun/45 text-sun-foreground",
            duty.status === "taken" && "bg-secondary text-secondary-foreground",
            duty.status === "open" && !cancelled && "bg-warning-soft text-warning",
            duty.status === "open" && cancelled && "bg-secondary text-muted-foreground",
          )}
          key={duty.id}
        >
          <span className="font-semibold">{duty.label}:</span>
          {duty.status === "mine" ? (
            <span className="inline-flex items-center gap-1 font-semibold">
              <Check aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
              You
            </span>
          ) : duty.status === "taken" ? (
            <span className="truncate">claimed by {assigneeLabel(duty)}</span>
          ) : cancelled ? (
            <span>open (event cancelled)</span>
          ) : (
            <span>
              open ·{" "}
              <a className="font-semibold underline underline-offset-2" href={dutiesHref}>
                claim it on Duties
              </a>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function OccurrenceCard({
  occurrence,
  selection,
}: {
  occurrence: OccurrenceView;
  selection: ScheduleSelection;
}): ReactNode {
  const detailHref = scheduleHref(`/app/schedule/events/${encodeURIComponent(occurrence.id)}`, {
    teamId: selection.teamId,
  });
  return (
    <li
      className={cn(
        cardClass,
        "p-4 transition-colors sm:p-5",
        occurrence.cancelled && "bg-card/70",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p
              className={cn(
                "text-sm font-semibold tabular-nums",
                occurrence.cancelled ? "text-muted-foreground line-through" : "text-foreground",
              )}
            >
              {occurrence.timeRange}
            </p>
            <KindBadge kind={occurrence.kind} />
            {occurrence.cancelled ? <CancelledBadge /> : null}
          </div>
          <h3 className="mt-1 break-words text-[1.0625rem] font-semibold leading-snug">
            <a className="hover:underline hover:underline-offset-4" href={detailHref}>
              {occurrence.title}
            </a>
          </h3>
          {occurrence.location === undefined ? null : (
            <p className="mt-1 flex items-start gap-1.5 break-words text-sm text-muted-foreground">
              <MapPin aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              {occurrence.location}
            </p>
          )}
        </div>
        <a className={buttonClass("secondary", "sm", "shrink-0")} href={detailHref}>
          {occurrence.cancelled ? "View" : "RSVP"}
          <span className="sr-only">
            {occurrence.cancelled ? " event" : " and attendance"} for {occurrence.title}
          </span>
          <ChevronRight aria-hidden="true" className="-mr-1 size-4 text-muted-foreground" />
        </a>
      </div>
      {occurrence.cancelled && occurrence.cancelledReason !== undefined ? (
        <p className="mt-3 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
          {occurrence.cancelledReason}
        </p>
      ) : null}
      <div className="mt-3 space-y-2.5 border-t border-border pt-3">
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <UsersRound aria-hidden="true" className="size-4 shrink-0" />
          <span className="sr-only">RSVP: </span>
          <span className="tabular-nums">{countsSummary(occurrence.counts)}</span>
        </p>
        <DutyStatus
          cancelled={occurrence.cancelled}
          duties={occurrence.duties}
          dutiesHref={scheduleHref("/app/duties", selection)}
        />
      </div>
    </li>
  );
}

function DayGroupList({
  groups,
  selection,
  muted,
}: {
  groups: readonly DayGroup[];
  selection: ScheduleSelection;
  muted: boolean;
}): ReactNode {
  return (
    <ol className="space-y-5">
      {groups.map((group) => (
        <li className="sm:grid sm:grid-cols-[3.25rem_minmax(0,1fr)] sm:gap-4" key={group.localDate}>
          <div>
            <h3 className="mb-2 text-[0.8125rem] font-semibold text-muted-foreground sm:sr-only">
              <time dateTime={group.localDate}>{dayLabel(group.localDate)}</time>
            </h3>
            <DateTile
              className="sticky top-6 hidden sm:flex"
              localDate={group.localDate}
              tone={muted ? "muted" : "default"}
            />
          </div>
          <ul className="min-w-0 space-y-3">
            {group.occurrences.map((occurrence) => (
              <OccurrenceCard key={occurrence.id} occurrence={occurrence} selection={selection} />
            ))}
          </ul>
        </li>
      ))}
    </ol>
  );
}

export function DayGroups({
  label,
  groups,
  selection,
  empty,
  collapsed = false,
}: {
  label: string;
  groups: readonly DayGroup[];
  selection: ScheduleSelection;
  empty: ReactNode;
  collapsed?: boolean;
}): ReactNode {
  const headingId = `schedule-${label.toLowerCase()}`;
  const count = groups.reduce((total, group) => total + group.occurrences.length, 0);
  if (collapsed) {
    return (
      <section aria-labelledby={headingId} className="mt-10">
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-2">
            <h2 className="font-display text-lg font-bold tracking-tight" id={headingId}>
              {label}
            </h2>
            <span className={pillClass("neutral")}>{count}</span>
            <ChevronDown
              aria-hidden="true"
              className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
            />
          </summary>
          <div className="mt-4">
            {groups.length === 0 ? (
              empty
            ) : (
              <DayGroupList groups={groups} muted selection={selection} />
            )}
          </div>
        </details>
      </section>
    );
  }
  return (
    <section aria-labelledby={headingId} className="mt-8">
      <SectionHeading className="mb-4" id={headingId} title={label} />
      {groups.length === 0 ? (
        empty
      ) : (
        <DayGroupList groups={groups} muted={false} selection={selection} />
      )}
    </section>
  );
}
