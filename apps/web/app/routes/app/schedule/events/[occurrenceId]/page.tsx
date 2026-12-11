import type { ReactNode } from "react";

import type { Context, PageDef, PageProps } from "@lesto/web";
import {
  ArrowLeft,
  CalendarPlus,
  Globe2,
  MapPin,
  NotebookText,
  Pencil,
  Repeat,
  TriangleAlert,
} from "lucide-react";

import { ButtonLink } from "../../../../../components/ui/button";
import { DateTile } from "../../../../../components/ui/date-tile";
import { PageHeader, SectionHeading } from "../../../../../components/ui/page-header";
import { cardClass } from "../../../../../components/ui/styles";
import ScheduleAttendanceIsland from "../../../../../islands/schedule-attendance";
import ScheduleCancelIsland from "../../../../../islands/schedule-cancel";
import { cn } from "../../../../../lib/utils";
import { dayLabel, repeatSummary, scheduleHref } from "../../../../../schedule/format";
import {
  loadOccurrenceDetail,
  queryValue,
  resolveTeamScope,
  statusForScope,
} from "../../../../../schedule/schedule-data";
import type { OccurrenceDetail } from "../../../../../schedule/schedule-data";
import {
  CancelledBadge,
  DutyStatus,
  KindBadge,
  ScheduleFailure,
} from "../../../../../schedule/schedule-views";

type Path = "/app/schedule/events/:occurrenceId";

type DetailData =
  | { readonly state: "signed-out" | "no-team" | "not-found" | "error"; readonly backHref?: string }
  | ({
      readonly state: "ready";
      readonly teamId: string;
      readonly teamName: string;
      readonly canManage: boolean;
    } & OccurrenceDetail);

const load = async (c: Context<Path>): Promise<DetailData> => {
  const scope = await resolveTeamScope(c, queryValue(c, "team"));
  statusForScope(c, scope.state);
  if (scope.state !== "team") return { state: scope.state };

  const backHref = scheduleHref("/app/schedule", { teamId: scope.team.id });
  const detail = await loadOccurrenceDetail(scope, c.param("occurrenceId"));
  statusForScope(c, detail.state);
  if (detail.state !== "ready") return { state: detail.state, backHref };
  return {
    ...detail,
    teamId: scope.team.id,
    teamName: scope.team.name,
    canManage: scope.team.canManage,
  };
};

type ReadyData = Extract<DetailData, { state: "ready" }>;

function Fact({ icon, children }: { icon: ReactNode; children: ReactNode }): ReactNode {
  return (
    <li className="flex items-start gap-2.5">
      <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>
      <div className="min-w-0 break-words">{children}</div>
    </li>
  );
}

const factIconClass = "size-4";

function EventHero({ data }: { data: ReadyData }): ReactNode {
  const { occurrence, series, season, teamId } = data;
  const icsHref = `/api/teams/${encodeURIComponent(teamId)}/occurrences/${encodeURIComponent(occurrence.id)}/export`;
  return (
    <section aria-label="Event details" className={cn(cardClass, "p-4 sm:p-5")}>
      <div className="flex items-start gap-4">
        <DateTile
          className="w-14"
          localDate={occurrence.localDate}
          tone={occurrence.cancelled ? "muted" : "strong"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <KindBadge kind={occurrence.kind} />
            {occurrence.cancelled ? <CancelledBadge /> : null}
          </div>
          <p className="mt-1.5 text-[1.0625rem] font-semibold leading-snug">
            <time dateTime={occurrence.localDate}>{dayLabel(occurrence.localDate)}</time>
          </p>
          <p
            className={cn(
              "mt-0.5 text-[0.9375rem] tabular-nums",
              occurrence.cancelled ? "text-muted-foreground line-through" : "text-foreground",
            )}
          >
            {occurrence.timeRange}
          </p>
        </div>
      </div>

      {occurrence.cancelled ? (
        <p
          className="mt-4 flex items-start gap-2 rounded-xl bg-danger-soft px-3.5 py-3 text-sm text-danger"
          role="note"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            <span className="font-semibold">This date is cancelled.</span>{" "}
            {occurrence.cancelledReason ?? ""}
          </span>
        </p>
      ) : null}

      <ul className="mt-4 space-y-2.5 border-t border-border pt-4 text-[0.9375rem]">
        {occurrence.location === undefined ? null : (
          <Fact icon={<MapPin aria-hidden="true" className={factIconClass} />}>
            {occurrence.location}
          </Fact>
        )}
        <Fact icon={<Repeat aria-hidden="true" className={factIconClass} />}>
          {repeatSummary(series)}
          <span className="text-muted-foreground"> · {season.label}</span>
        </Fact>
        <Fact icon={<Globe2 aria-hidden="true" className={factIconClass} />}>
          <span className="text-muted-foreground">Times in {season.timeZone}</span>
        </Fact>
        {occurrence.notes === undefined ? null : (
          <Fact icon={<NotebookText aria-hidden="true" className={factIconClass} />}>
            <span className="whitespace-pre-line">{occurrence.notes}</span>
          </Fact>
        )}
      </ul>

      <div className="mt-4 border-t border-border pt-3">
        <a
          className="-mx-2 inline-flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm font-semibold text-primary hover:bg-muted"
          href={icsHref}
        >
          <CalendarPlus aria-hidden="true" className="size-4" />
          Add to calendar (.ics)
        </a>
      </div>
    </section>
  );
}

function DutySection({ data }: { data: ReadyData }): ReactNode {
  const { occurrence, season, teamId } = data;
  return (
    <section aria-labelledby="event-duty-title">
      <SectionHeading id="event-duty-title" title="Snack duty" />
      <div className={cn(cardClass, "mt-3 p-4 sm:p-5")}>
        <DutyStatus
          cancelled={occurrence.cancelled}
          duties={occurrence.duties}
          dutiesHref={scheduleHref("/app/duties", { teamId, seasonId: season.id })}
        />
      </div>
    </section>
  );
}

function CoachTools({ data }: { data: ReadyData }): ReactNode {
  const { occurrence, series, teamId } = data;
  return (
    <section
      aria-label="Coach tools"
      className="rounded-2xl border border-dashed border-input p-4 sm:p-5"
    >
      <h2 className="text-sm font-semibold text-muted-foreground">Coach tools</h2>
      <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start">
        <ButtonLink
          href={scheduleHref(`/app/schedule/series/${encodeURIComponent(series.id)}/edit`, {
            teamId,
          })}
          variant="secondary"
        >
          <Pencil aria-hidden="true" className="-ml-1 size-4" />
          Edit series
        </ButtonLink>
        {occurrence.cancelled ? null : (
          <div className="sm:min-w-0 sm:flex-1">
            <ScheduleCancelIsland
              eventTitle={occurrence.title}
              occurrenceId={occurrence.id}
              teamId={teamId}
            />
          </div>
        )}
      </div>
    </section>
  );
}

function BackLink({ href }: { href: string }): ReactNode {
  return (
    <nav aria-label="Breadcrumb">
      <a
        className="-ml-2 inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-sm font-semibold text-muted-foreground hover:bg-muted hover:text-foreground"
        href={href}
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        Schedule
      </a>
    </nav>
  );
}

function EventDetail(data: PageProps<typeof load>): ReactNode {
  if (data.state !== "ready")
    return <ScheduleFailure backHref={data.backHref} state={data.state} />;

  const { occurrence, season, teamId } = data;
  const backHref = scheduleHref("/app/schedule", { teamId, seasonId: season.id });
  const attendance = (
    <ScheduleAttendanceIsland
      attendance={data.attendance}
      canManage={data.canManage}
      cancelled={occurrence.cancelled}
      occurrenceId={occurrence.id}
      teamId={teamId}
    />
  );
  return (
    <div className="max-w-3xl">
      <BackLink href={backHref} />
      <PageHeader
        className="mt-3"
        context={data.teamName}
        title={
          <span className={cn(occurrence.cancelled && "text-muted-foreground")}>
            {occurrence.title}
          </span>
        }
      />
      <div className="mt-6 space-y-8">
        <EventHero data={data} />
        {data.canManage ? (
          <>
            <DutySection data={data} />
            {attendance}
            <CoachTools data={data} />
          </>
        ) : (
          <>
            {attendance}
            <DutySection data={data} />
          </>
        )}
      </div>
    </div>
  );
}

const page: PageDef<Path, DetailData> = {
  component: EventDetail,
  load,
  metadata: (data) => ({
    title: data.state === "ready" ? `${data.occurrence.title} — Snackday` : "Event — Snackday",
    description: "Event details, RSVPs, and snack duty.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
