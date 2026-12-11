import type { ReactNode } from "react";

import type { Context, PageDef, PageProps } from "@lesto/web";

import { ArrowRight, ClipboardList, MapPin, UsersRound } from "lucide-react";

import { EmptyState } from "../../components/states/empty-state";
import { Avatar } from "../../components/ui/avatar";
import { ButtonLink } from "../../components/ui/button";
import { DateTile } from "../../components/ui/date-tile";
import { PageHeader, SectionHeading } from "../../components/ui/page-header";
import { cardClass, linkClass, pillClass } from "../../components/ui/styles";
import { cn } from "../../lib/utils";
import { appServices } from "../../lib/server/app-services";
import { authenticatedAdult } from "../../lib/server/identity";
import { listAccessibleTeams, loadRoster } from "../../lib/server/team-reads";
import type { RosterEntry } from "../../lib/server/team-reads";
import { LessonPathCard } from "../../lessons/lesson-card";
import type { LessonCardProps } from "../../lessons/lesson-card";
import { lessonServicesFrom, loadLessonCard } from "../../lessons/lessons";
import { ageOn, localDateIn } from "../../roster/age";
import { countsSummary, scheduleHref } from "../../schedule/format";
import type { ScheduleSelection } from "../../schedule/format";
import { loadSeasonSchedule, resolveSeasonScope } from "../../schedule/schedule-data";
import type { OccurrenceView } from "../../schedule/schedule-data";
import { CancelledBadge, DutyStatus, KindBadge } from "../../schedule/schedule-views";
import { PlayerCardSection } from "../../skills/player-card-section";
import type { PlayerCardEntry } from "../../skills/player-card-section";
import { loadPlayerCards } from "../../skills/skill-card";
import type { PlayerCard } from "../../skills/skill-card";
import { requestOrganizationId } from "../../tenant/tenant";

type OverviewChild = Omit<RosterEntry, "birthDate"> & { readonly age?: number };

interface HomeSchedule {
  readonly selection: ScheduleSelection;
  readonly today: string;
  readonly upcoming: readonly OccurrenceView[];
}

type OverviewData =
  | { readonly state: "signed-out" }
  | { readonly state: "no-team" }
  | {
      readonly state: "team";
      readonly firstName: string;
      readonly schedule?: HomeSchedule;
      readonly teamName: string;
      readonly seasonLabel: string | undefined;
      readonly roster: readonly OverviewChild[];
      readonly lesson?: LessonCardProps;
      readonly playerCards?: readonly PlayerCardEntry[];
    };

/**
 * The server loader IS the authorized read path: it resolves the signed-in
 * adult from the request's session cookie and reads that adult's data through
 * the same access-scoped helpers the /api/teams routes use, so the page and
 * the API cannot drift — teams the adult created AND teams they joined by
 * invitation both appear. Unauthenticated — or on the DB-less edge Worker,
 * where no services are registered — it resolves to the signed-out state: the
 * shell is not an authorization boundary, the DATA path is.
 */
const load = async (c: Context<"/app">): Promise<OverviewData> => {
  const services = appServices(c);
  if (services === undefined) return { state: "signed-out" };

  const identity = await authenticatedAdult(services.db, services.sessions, c.header("cookie"));
  if (identity === undefined) return { state: "signed-out" };

  const organizationId = await requestOrganizationId(services.db, c);
  const accessible = await listAccessibleTeams(services.db, identity.person.id, organizationId);
  const first = accessible[0];
  if (first === undefined) return { state: "no-team" };
  const scope = { teamId: first.team.id, organizationId };

  const season = first.seasons[0];
  const entries =
    season === undefined
      ? []
      : await loadRoster(
          services.db,
          scope,
          season.id,
          {
            personId: identity.person.id,
            access: first.access,
          },
          services.clock,
        );
  const today = season === undefined ? "" : localDateIn(services.clock(), season.timeZone);
  const roster = entries.map((entry) => overviewChild(entry, today));
  const lessons = lessonServicesFrom(c);
  const card =
    lessons === undefined ? undefined : await loadLessonCard(lessons, identity.person.id, scope);
  const lesson =
    card === undefined ? undefined : { ...card, players: answerPlayers(card.progress, roster) };
  const playerCards =
    lessons === undefined
      ? []
      : cardEntries(await loadPlayerCards(lessons, identity.person.id, organizationId));
  const schedule = await loadHomeSchedule(c);
  return {
    state: "team",
    firstName: firstNameOf(identity.person.displayName),
    ...(schedule === undefined ? {} : { schedule }),
    ...(lesson === undefined ? {} : { lesson }),
    ...(playerCards.length === 0 ? {} : { playerCards }),
    teamName: first.team.name,
    seasonLabel: season?.label,
    roster,
  };
};

const COMING_UP_LIMIT = 4;

async function loadHomeSchedule(c: Context<"/app">): Promise<HomeSchedule | undefined> {
  const scope = await resolveSeasonScope(c);
  if (scope.state !== "season") return undefined;
  const schedule = await loadSeasonSchedule(scope);
  if (schedule === undefined) return undefined;
  return {
    selection: { teamId: scope.team.id, seasonId: scope.season.id },
    today: localDateIn(scope.services.clock(), scope.season.timeZone),
    upcoming: schedule.occurrences.filter((occurrence) => !occurrence.past),
  };
}

function firstNameOf(displayName: string): string {
  return displayName.trim().split(/\s+/u)[0] ?? displayName;
}

function overviewChild(entry: RosterEntry, today: string): OverviewChild {
  const { birthDate, ...visible } = entry;
  const age = birthDate === undefined ? undefined : ageOn(birthDate, today);
  return age === undefined ? visible : { ...visible, age };
}

function answerPlayers(
  progress: readonly { readonly participantId: string }[],
  roster: readonly OverviewChild[],
) {
  return progress.map((entry, index) => ({
    participantId: entry.participantId,
    label:
      roster.find((candidate) => candidate.participantId === entry.participantId)?.displayName ??
      `Player ${index + 1}`,
  }));
}

function cardEntries(cards: readonly PlayerCard[]): PlayerCardEntry[] {
  return cards.map(({ participantId, teamId, label, card }) => ({
    participantId,
    teamId,
    label,
    overall: card.overall,
    areas: card.areas.map(({ area, rating }) => ({ area, rating })),
  }));
}

function HomeIntro({ lede }: { lede: string }): ReactNode {
  return <PageHeader description={lede} title="Home" />;
}

function SignedOut(): ReactNode {
  return (
    <div>
      <HomeIntro lede="Sign in and Home shows your real team, season, and players." />
      <div className="mt-8">
        <EmptyState
          action={<ButtonLink href="/sign-in">Sign in</ButtonLink>}
          description="Team data is private to its signed-in adults, so nothing is shown until you sign in."
          title="Signed out"
        />
      </div>
    </div>
  );
}

function NoTeam(): ReactNode {
  return (
    <div>
      <HomeIntro lede="You are signed in, but you are not on a team yet." />
      <div className="mt-8">
        <EmptyState
          description="Create your team and season, or open an invitation from your coach, and Home fills in."
          title="No team yet"
        />
      </div>
    </div>
  );
}

const MS_PER_DAY = 86_400_000;

function daysBetween(fromLocalDate: string, toLocalDate: string): number {
  return Math.round(
    (Date.parse(`${toLocalDate}T00:00:00Z`) - Date.parse(`${fromLocalDate}T00:00:00Z`)) /
      MS_PER_DAY,
  );
}

function relativeDay(localDate: string, today: string): string {
  const days = daysBetween(today, localDate);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  const instant = new Date(`${localDate}T12:00:00Z`);
  const options: Intl.DateTimeFormatOptions =
    days > 1 && days < 7
      ? { weekday: "long", timeZone: "UTC" }
      : { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" };
  return new Intl.DateTimeFormat("en-US", options).format(instant);
}

function eventHref(occurrence: OccurrenceView, selection: ScheduleSelection): string {
  return scheduleHref(`/app/schedule/events/${encodeURIComponent(occurrence.id)}`, {
    teamId: selection.teamId,
  });
}

function NextUp({ schedule }: { schedule: HomeSchedule }): ReactNode {
  const next = schedule.upcoming.find((occurrence) => !occurrence.cancelled);
  if (next === undefined) {
    return (
      <section aria-labelledby="next-up-title" className={cn(cardClass, "p-5")}>
        <h2 className="font-display text-lg font-bold tracking-tight" id="next-up-title">
          Next up
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Nothing is on the schedule yet. New practices and games show up here.
        </p>
      </section>
    );
  }
  const href = eventHref(next, schedule.selection);
  return (
    <section
      aria-labelledby="next-up-title"
      className={cn(cardClass, "relative overflow-hidden p-5 sm:p-6")}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-16 -top-20 size-56 rounded-full bg-accent/70"
      />
      <div className="relative">
        <div className="flex items-center justify-between gap-3">
          <h2
            className="text-[0.8125rem] font-semibold uppercase tracking-wide text-primary"
            id="next-up-title"
          >
            Next up · {relativeDay(next.localDate, schedule.today)}
          </h2>
          <KindBadge kind={next.kind} />
        </div>
        <div className="mt-4 flex items-start gap-4">
          <DateTile localDate={next.localDate} tone="strong" />
          <div className="min-w-0">
            <p className="font-display text-xl font-bold leading-snug tracking-tight sm:text-2xl">
              <a className="hover:underline hover:underline-offset-4" href={href}>
                {next.title}
              </a>
            </p>
            <p className="mt-1 text-[0.9375rem] font-medium tabular-nums">{next.timeRange}</p>
            {next.location === undefined ? null : (
              <p className="mt-1 flex items-start gap-1.5 text-sm text-muted-foreground">
                <MapPin aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                {next.location}
              </p>
            )}
          </div>
        </div>
        <div className="mt-5 space-y-3 border-t border-border pt-4">
          <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <UsersRound aria-hidden="true" className="size-4 shrink-0" />
            <span className="tabular-nums">{countsSummary(next.counts)}</span>
          </p>
          <DutyStatus
            cancelled={false}
            duties={next.duties}
            dutiesHref={scheduleHref("/app/duties", schedule.selection)}
          />
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          <ButtonLink href={href}>
            RSVP and details
            <ArrowRight aria-hidden="true" className="-mr-1 size-4" />
          </ButtonLink>
        </div>
      </div>
    </section>
  );
}

function ComingUp({ schedule }: { schedule: HomeSchedule }): ReactNode {
  const nextId = schedule.upcoming.find((occurrence) => !occurrence.cancelled)?.id;
  const later = schedule.upcoming
    .filter((occurrence) => occurrence.id !== nextId)
    .slice(0, COMING_UP_LIMIT);
  if (later.length === 0) return null;
  return (
    <section aria-labelledby="coming-up-title">
      <SectionHeading
        id="coming-up-title"
        meta={
          <a className={linkClass} href={scheduleHref("/app/schedule", schedule.selection)}>
            Full schedule
          </a>
        }
        title="Coming up"
      />
      <ul className={cn(cardClass, "mt-3 divide-y divide-border")}>
        {later.map((occurrence) => (
          <li key={occurrence.id}>
            <a
              className="flex items-center gap-3 px-4 py-3 transition-colors first:rounded-t-2xl last:rounded-b-2xl hover:bg-muted/60"
              href={eventHref(occurrence, schedule.selection)}
            >
              <DateTile
                className="w-11 py-1 [&>span:nth-child(2)]:text-lg"
                localDate={occurrence.localDate}
                tone={occurrence.cancelled ? "muted" : "default"}
              />
              <span className="min-w-0 flex-1">
                <span
                  className={cn(
                    "block truncate text-[0.9375rem] font-semibold",
                    occurrence.cancelled && "text-muted-foreground line-through",
                  )}
                >
                  {occurrence.title}
                </span>
                <span className="block truncate text-[0.8125rem] text-muted-foreground tabular-nums">
                  {relativeDay(occurrence.localDate, schedule.today)} · {occurrence.timeRange}
                </span>
              </span>
              {occurrence.cancelled ? <CancelledBadge /> : <KindBadge kind={occurrence.kind} />}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DutySummary({ schedule }: { schedule: HomeSchedule }): ReactNode {
  const active = schedule.upcoming.filter((occurrence) => !occurrence.cancelled);
  const mine = active.flatMap((occurrence) =>
    occurrence.duties
      .filter((duty) => duty.status === "mine")
      .map((duty) => ({ duty, occurrence })),
  );
  const open = active.reduce(
    (total, occurrence) => total + occurrence.duties.filter((d) => d.status === "open").length,
    0,
  );
  const dutiesHref = scheduleHref("/app/duties", schedule.selection);
  return (
    <section aria-labelledby="your-jobs-title">
      <SectionHeading
        id="your-jobs-title"
        meta={
          <a className={linkClass} href={dutiesHref}>
            All duties
          </a>
        }
        title="Your jobs"
      />
      <div className={cn(cardClass, "mt-3")}>
        {mine.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground">You have no jobs coming up.</p>
        ) : (
          <ul className="divide-y divide-border">
            {mine.map(({ duty, occurrence }) => (
              <li className="flex items-center gap-3 px-4 py-3" key={duty.id}>
                <span
                  aria-hidden="true"
                  className="grid size-9 shrink-0 place-items-center rounded-xl bg-sun/45 text-sun-foreground"
                >
                  <ClipboardList className="size-[1.125rem]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[0.9375rem] font-semibold">
                    {duty.label}
                  </span>
                  <span className="block truncate text-[0.8125rem] text-muted-foreground">
                    {occurrence.title} · {relativeDay(occurrence.localDate, schedule.today)}
                  </span>
                </span>
                <span className={pillClass("sun")}>You</span>
              </li>
            ))}
          </ul>
        )}
        {open === 0 ? null : (
          <a
            className="flex items-center justify-between gap-3 rounded-b-2xl border-t border-border bg-warning-soft/60 px-4 py-3 text-sm font-semibold text-warning hover:bg-warning-soft"
            href={dutiesHref}
          >
            <span>
              {open === 1 ? "1 open job needs a volunteer" : `${open} open jobs need a volunteer`}
            </span>
            <ArrowRight aria-hidden="true" className="size-4" />
          </a>
        )}
      </div>
    </section>
  );
}

function GuardianLine({ guardians }: { guardians: RosterEntry["guardians"] }): ReactNode {
  if (guardians.length === 0) {
    return (
      <span className="block text-[0.8125rem] text-muted-foreground">
        No guardians on file yet.
      </span>
    );
  }
  return (
    <ul aria-label="Guardians" className="flex flex-wrap gap-x-2 text-[0.8125rem]">
      {guardians.map((guardian) => (
        <li key={guardian.guardianId}>
          <span className="font-medium text-foreground">{guardian.displayName}</span>{" "}
          <span className="text-muted-foreground">({guardian.relationship})</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The child's invitation state, as COUNTS. The roster projection deliberately
 * carries no invitee label and no link (team-reads.ts explains why), so this
 * line can say how many guardian invitations are outstanding without repeating
 * the inviter's wording — which routinely quotes the child.
 */
function InvitationStatus({
  invitations,
}: {
  invitations: NonNullable<RosterEntry["guardianInvitations"]>;
}): ReactNode {
  const parts: string[] = [];
  if (invitations.pending > 0) parts.push(`${invitations.pending} invited`);
  if (invitations.expired > 0) parts.push(`${invitations.expired} expired`);
  if (invitations.accepted > 0) parts.push(`${invitations.accepted} joined`);
  if (parts.length === 0) return null;

  return (
    <span className={pillClass(invitations.pending > 0 ? "amber" : "neutral", "mt-1")}>
      Guardian invitations: {parts.join(", ")}
    </span>
  );
}

function RosterSection({ roster }: { roster: readonly OverviewChild[] }): ReactNode {
  if (roster.length === 0) {
    return (
      <EmptyState
        description="Add participants and their guardians to this season and they will appear here."
        title="No roster yet"
      />
    );
  }

  return (
    <ul className={cn(cardClass, "divide-y divide-border")}>
      {roster.map((entry) => (
        <li className="flex items-start gap-3 px-4 py-3.5" key={entry.participantId}>
          <Avatar name={entry.displayName} />
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-[0.9375rem] font-semibold">{entry.displayName}</span>
              <span className="text-[0.8125rem] text-muted-foreground">
                {entry.age === undefined ? "Age not on file" : `Age ${entry.age}`}
              </span>
            </p>
            {entry.guardianInvitations === undefined ? null : (
              <div className="mt-0.5">
                <GuardianLine guardians={entry.guardians} />
                <InvitationStatus invitations={entry.guardianInvitations} />
              </div>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function TeamOverview({
  firstName,
  lesson,
  playerCards,
  roster,
  schedule,
  seasonLabel,
  teamName,
}: {
  firstName: string;
  lesson: LessonCardProps | undefined;
  playerCards: readonly PlayerCardEntry[] | undefined;
  roster: readonly OverviewChild[];
  schedule: HomeSchedule | undefined;
  seasonLabel: string | undefined;
  teamName: string;
}): ReactNode {
  return (
    <div>
      <PageHeader
        context={`${teamName} · ${seasonLabel === undefined ? "No season yet" : seasonLabel}`}
        title={`Hi, ${firstName}`}
      />
      <div className="mt-6 space-y-8">
        {schedule === undefined ? null : (
          <>
            <NextUp schedule={schedule} />
            <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
              <DutySummary schedule={schedule} />
              <ComingUp schedule={schedule} />
            </div>
          </>
        )}
        {lesson === undefined ? null : <LessonPathCard {...lesson} />}
        {playerCards === undefined ? null : <PlayerCardSection players={playerCards} />}
        <section aria-labelledby="home-roster-title">
          <SectionHeading
            id="home-roster-title"
            meta={
              <a className={linkClass} href="/app/roster">
                Roster
              </a>
            }
            title="Players"
          />
          <div className="mt-3">
            <RosterSection roster={roster} />
          </div>
        </section>
      </div>
    </div>
  );
}

function Overview(data: PageProps<typeof load>): ReactNode {
  if (data.state === "signed-out") return <SignedOut />;
  if (data.state === "no-team") return <NoTeam />;

  return (
    <TeamOverview
      firstName={data.firstName}
      lesson={data.lesson}
      playerCards={data.playerCards}
      roster={data.roster}
      schedule={data.schedule}
      seasonLabel={data.seasonLabel}
      teamName={data.teamName}
    />
  );
}

const page: PageDef<"/app", OverviewData> = {
  component: Overview,
  load,
  metadata: () => ({
    title: "Home — Snackday",
    description: "Your Snackday team workspace for schedules, members, and shared duties.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
