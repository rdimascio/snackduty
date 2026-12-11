import type { ReactNode } from "react";

import { ChevronRight, FileSpreadsheet, UserPlus } from "lucide-react";

import { EmptyState } from "../components/states/empty-state";
import { Avatar } from "../components/ui/avatar";
import { ButtonLink } from "../components/ui/button";
import { PageHeader, SectionHeading } from "../components/ui/page-header";
import { buttonClass, cardClass, pillClass } from "../components/ui/styles";
import type { PillTone } from "../components/ui/styles";
import RosterAddParticipant from "../islands/roster-add-participant";
import RosterImport from "../islands/roster-import";
import RosterLinkGuardian from "../islands/roster-link-guardian";
import { NotFoundState } from "../routes/not-found";
import { rosterHref } from "./roster-data";
import type {
  RosterChild,
  RosterInvitations,
  RosterPageData,
  RosterSeasonChoice,
  RosterTeamChoice,
} from "./roster-data";

type TeamData = Extract<RosterPageData, { state: "no-season" | "error" | "roster" }>;

function SignedOut(): ReactNode {
  return (
    <div>
      <PageHeader description="Sign in to see your team's roster." title="Roster" />
      <div className="mt-8">
        <EmptyState
          description="Children's details are private to their team's signed-in adults, so nothing is shown until you sign in."
          title="Signed out"
        />
      </div>
    </div>
  );
}

function NoTeam(): ReactNode {
  return (
    <div>
      <PageHeader description="You are signed in, but you are not on a team yet." title="Roster" />
      <div className="mt-8">
        <EmptyState
          description="Create a team, or accept an invitation from a coach, and its roster will show here."
          title="No team yet"
        />
      </div>
    </div>
  );
}

function TeamPicker({
  teams,
  teamId,
  seasonId,
}: {
  teams: readonly RosterTeamChoice[];
  teamId: string;
  seasonId: string | undefined;
}): ReactNode {
  const choices = teams.flatMap((team) =>
    team.seasons.length === 0
      ? [{ team, season: undefined as RosterSeasonChoice | undefined }]
      : team.seasons.map((season) => ({ team, season })),
  );
  if (choices.length < 2) return null;
  return (
    <nav aria-label="Choose a team and season" className="mt-5 flex flex-wrap gap-2">
      {choices.map(({ team, season }) => {
        const current = team.teamId === teamId && season?.seasonId === seasonId;
        return (
          <a
            aria-current={current ? "page" : undefined}
            className="inline-flex min-h-9 items-center rounded-full border border-border bg-card px-3.5 text-sm font-semibold text-foreground shadow-card hover:bg-muted aria-[current=page]:border-transparent aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground"
            href={rosterHref(team.teamId, season?.seasonId)}
            key={`${team.teamId}:${season?.seasonId ?? "none"}`}
          >
            {team.teamName}
            {season === undefined ? null : (
              <span className="font-normal opacity-75">&nbsp;· {season.label}</span>
            )}
          </a>
        );
      })}
    </nav>
  );
}

interface InvitationPill {
  readonly label: string;
  readonly tone: PillTone;
}

function invitationPills(invitations: RosterInvitations): InvitationPill[] {
  const pills: InvitationPill[] = [];
  if (invitations.pending > 0)
    pills.push({ label: `${invitations.pending} invited`, tone: "amber" });
  if (invitations.expired > 0) {
    pills.push({ label: `${invitations.expired} expired`, tone: "neutral" });
  }
  if (invitations.accepted > 0) {
    pills.push({ label: `${invitations.accepted} joined`, tone: "green" });
  }
  return pills;
}

function InvitationPills({ invitations }: { invitations: RosterInvitations }): ReactNode {
  const pills = invitationPills(invitations);
  if (pills.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      <span className="sr-only">Guardian invitations: </span>
      {pills.map((pill) => (
        <span className={pillClass(pill.tone)} key={pill.label}>
          {pill.label}
        </span>
      ))}
    </span>
  );
}

function GuardianLine({ guardians }: { guardians: RosterChild["guardians"] }): ReactNode {
  if (guardians.length === 0) return <p>No guardians linked yet.</p>;
  return (
    <p>
      <span className="sr-only">Guardians: </span>
      {guardians.map((guardian, index) => (
        <span key={guardian.guardianId}>
          {index === 0 ? null : ", "}
          <span className="font-medium text-foreground/80">{guardian.displayName}</span>
          {` (${guardian.relationship})`}
        </span>
      ))}
    </p>
  );
}

function ageLine(child: RosterChild): string {
  return child.age === undefined ? "Age not on file" : `Age ${child.age}`;
}

function PlayerName({ child }: { child: RosterChild }): ReactNode {
  const nameClass = "text-[0.9375rem] font-semibold leading-6";
  if (child.cardHref === undefined) return <p className={nameClass}>{child.displayName}</p>;
  return (
    <a
      aria-label={`${child.displayName} player card`}
      className={`${nameClass} underline-offset-4 hover:underline`}
      href={child.cardHref}
    >
      {child.displayName}
    </a>
  );
}

function LinkGuardianDisclosure({ child }: { child: RosterChild }): ReactNode {
  return (
    <details className="group mt-1.5 ml-12">
      <summary
        className={buttonClass(
          "ghost",
          "sm",
          "-ml-3 cursor-pointer list-none text-muted-foreground hover:text-foreground group-open:bg-muted group-open:text-foreground [&::-webkit-details-marker]:hidden",
        )}
      >
        <UserPlus aria-hidden="true" className="size-4" strokeWidth={1.9} />
        Link a guardian
      </summary>
      <div className="mt-2 rounded-xl border border-border bg-background p-3 sm:p-4">
        <RosterLinkGuardian childName={child.displayName} participantId={child.participantId} />
      </div>
    </details>
  );
}

function PlayerRow({ child, canManage }: { child: RosterChild; canManage: boolean }): ReactNode {
  return (
    <li className="px-4 py-3 sm:px-5">
      <div className="flex min-h-10 items-center gap-3">
        <Avatar name={child.displayName} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <PlayerName child={child} />
            <InvitationPills invitations={child.invitations} />
          </div>
          <div className="mt-0.5 flex flex-col text-[0.8125rem] leading-5 text-muted-foreground sm:flex-row sm:flex-wrap sm:gap-x-1.5">
            <p className="tabular-nums">{ageLine(child)}</p>
            <span aria-hidden="true" className="hidden sm:inline">
              ·
            </span>
            <GuardianLine guardians={child.guardians} />
          </div>
        </div>
        {child.cardHref === undefined ? null : (
          <ButtonLink
            className="shrink-0 max-sm:size-9 max-sm:px-0 sm:pr-2"
            href={child.cardHref}
            size="sm"
            variant="secondary"
          >
            <span className="max-sm:sr-only">Player card</span>
            <ChevronRight aria-hidden="true" className="size-4 sm:-ml-1" strokeWidth={1.9} />
          </ButtonLink>
        )}
      </div>
      {canManage ? <LinkGuardianDisclosure child={child} /> : null}
    </li>
  );
}

function PlayerList({
  players,
  canManage,
}: {
  players: readonly RosterChild[];
  canManage: boolean;
}): ReactNode {
  if (players.length === 0) {
    return canManage ? (
      <EmptyState
        description="Add a player below, or import your roster from a CSV file."
        title="No players yet"
      />
    ) : (
      <EmptyState
        description="None of your children are on this season's roster. Ask a coach to add them or to send you an invitation."
        title="No children of yours here"
      />
    );
  }
  return (
    <section aria-labelledby="roster-players-heading">
      <SectionHeading
        id="roster-players-heading"
        meta={
          <span className="tabular-nums">
            {players.length === 1 ? "1 player" : `${players.length} players`}
          </span>
        }
        title="Players"
      />
      <ul
        aria-label="Players"
        className={`${cardClass} mt-4 divide-y divide-border overflow-hidden`}
      >
        {players.map((child) => (
          <PlayerRow canManage={canManage} child={child} key={child.participantId} />
        ))}
      </ul>
    </section>
  );
}

function ToolCard({
  icon,
  title,
  description,
  children,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div className={`${cardClass} p-4 sm:p-5`}>
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="grid size-9 shrink-0 place-items-center rounded-xl bg-accent text-accent-foreground"
        >
          {icon}
        </span>
        <div className="min-w-0">
          <h3 className="text-[1.0625rem] font-semibold leading-6">{title}</h3>
          <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
        </div>
      </div>
      <div className="mt-4">{children}</div>
    </div>
  );
}

function CoachTools({ teamId, seasonId }: { teamId: string; seasonId: string }): ReactNode {
  return (
    <section aria-label="Coach tools" className="mt-10">
      <SectionHeading title="Add players" />
      <div className="mt-4 grid items-start gap-3 lg:grid-cols-2">
        <ToolCard
          description="A child needs no account and no email address."
          icon={<UserPlus className="size-[18px]" strokeWidth={1.9} />}
          title="Add a player"
        >
          <RosterAddParticipant seasonId={seasonId} teamId={teamId} />
        </ToolCard>
        <ToolCard
          description="Preview every row first. Nothing is saved until you confirm."
          icon={<FileSpreadsheet className="size-[18px]" strokeWidth={1.9} />}
          title="Import from CSV"
        >
          <RosterImport seasonId={seasonId} teamId={teamId} />
        </ToolCard>
      </div>
    </section>
  );
}

function rosterDescription(data: TeamData): string {
  if (data.state === "no-season") return "No season yet";
  return data.canManage
    ? `${data.season.label} · coach view`
    : `${data.season.label} · your children`;
}

function TeamRoster(data: TeamData): ReactNode {
  const seasonId = data.state === "no-season" ? undefined : data.season.seasonId;
  return (
    <div>
      <PageHeader
        context={data.team.teamName}
        description={rosterDescription(data)}
        title="Roster"
      />
      <TeamPicker seasonId={seasonId} teamId={data.team.teamId} teams={data.teams} />
      <div className="mt-8">
        {data.state === "no-season" ? (
          <EmptyState
            description="Create a season for this team and its roster will show here."
            title="No season yet"
          />
        ) : data.state === "error" ? (
          <section className={`${cardClass} p-8 text-center`} role="alert">
            <h2 className="font-display text-lg font-bold tracking-tight">
              The roster did not load
            </h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Reload the page to try again. Nothing on the roster changed.
            </p>
          </section>
        ) : (
          <PlayerList canManage={data.canManage} players={data.children} />
        )}
      </div>
      {data.state === "roster" && data.canManage ? (
        <CoachTools seasonId={data.season.seasonId} teamId={data.team.teamId} />
      ) : null}
    </div>
  );
}

export function RosterPage(data: RosterPageData): ReactNode {
  if (data.state === "signed-out") return <SignedOut />;
  if (data.state === "no-team") return <NoTeam />;
  if (data.state === "not-found") return <NotFoundState />;
  return <TeamRoster {...data} />;
}
