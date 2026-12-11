import type { ReactNode } from "react";

import type { Context, PageDef, PageProps } from "@lesto/web";
import { CalendarRange, Check, ChevronRight } from "lucide-react";

import { EmptyState } from "../../../components/states/empty-state";
import { ButtonLink } from "../../../components/ui/button";
import { PageHeader } from "../../../components/ui/page-header";
import { cardClass, pillClass } from "../../../components/ui/styles";
import TeamCalendarFeedIsland from "../../../islands/team-calendar-feed";
import TeamInvitationsIsland from "../../../islands/team-invitations";
import TeamMembersIsland from "../../../islands/team-members";
import TeamSeasonFormIsland from "../../../islands/team-season-form";
import { appServices } from "../../../lib/server/app-services";
import { authenticatedAdult } from "../../../lib/server/identity";
import { cn } from "../../../lib/utils";
import { loadTeamPage } from "../../../team/team-page-data";
import { requestOrganizationId } from "../../../tenant/tenant";
import type { SeasonView, TeamPageData, TeamPageTeam } from "../../../team/team-page-data";
import { formatDate, MemberList, RoleBadge, rowClass, SectionCard } from "../../../team/team-view";

function queryValue(c: Context<"/app/team">, name: string): string | undefined {
  const value = c.query(name)?.trim();
  return value === undefined || value === "" ? undefined : value;
}

const load = async (c: Context<"/app/team">): Promise<TeamPageData> => {
  const services = appServices(c);
  if (services === undefined) return { state: "signed-out" };

  const identity = await authenticatedAdult(services.db, services.sessions, c.header("cookie"));
  if (identity === undefined) return { state: "signed-out" };

  const data = await loadTeamPage(
    services.db,
    identity.person.id,
    await requestOrganizationId(services.db, c),
    { teamId: queryValue(c, "team"), seasonId: queryValue(c, "season") },
    services.clock,
  );
  if (data.state === "not-found") c.status(404);
  return data;
};

function teamHref(teamId: string, seasonId?: string): string {
  const query = new URLSearchParams({ team: teamId });
  if (seasonId !== undefined) query.set("season", seasonId);
  return `/app/team?${query.toString()}`;
}

function SignedOut(): ReactNode {
  return (
    <div>
      <PageHeader
        description="Sign in to see your team, its seasons, and its adults."
        title="Team"
      />
      <div className="mt-8">
        <EmptyState
          description="Team details are private to the team's signed-in adults, so nothing is shown until you sign in."
          title="Signed out"
        />
      </div>
    </div>
  );
}

function NoTeam(): ReactNode {
  return (
    <div>
      <PageHeader description="You are signed in, but you are not on a team yet." title="Team" />
      <div className="mt-8">
        <EmptyState
          description="Create a team in the Snackday app, or open an invitation link from a coach to join one."
          title="No team yet"
        />
      </div>
    </div>
  );
}

function TeamNotFound(): ReactNode {
  return (
    <div>
      <PageHeader description="This team or season is not available to you." title="Team" />
      <div className="mt-8">
        <EmptyState
          action={<ButtonLink href="/app/team">Go to your team</ButtonLink>}
          description="The link may be old, or you may not be on this team. Ask the team owner for an invitation."
          title="Team not found"
        />
      </div>
    </div>
  );
}

function TeamSwitcher({ data }: { data: TeamPageTeam }): ReactNode {
  if (data.teams.length < 2) return null;
  return (
    <nav aria-label="Your teams" className="mt-5 flex flex-wrap gap-2">
      {data.teams.map((team) => (
        <a
          aria-current={team.id === data.teamId ? "page" : undefined}
          className="inline-flex min-h-9 items-center rounded-full border border-border bg-card px-3.5 text-sm font-semibold text-foreground hover:bg-muted aria-[current=page]:border-transparent aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground"
          href={teamHref(team.id)}
          key={team.id}
        >
          {team.name}
        </a>
      ))}
    </nav>
  );
}

function TeamSummary({ data }: { data: TeamPageTeam }): ReactNode {
  return (
    <dl
      className={cn(
        cardClass,
        "mt-5 flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 text-sm sm:px-5",
      )}
    >
      <div className="flex items-center gap-2">
        <dt className="text-muted-foreground">Your role</dt>
        <dd>
          <RoleBadge role={data.viewerRole} />
        </dd>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <dt className="flex items-center gap-1.5 text-muted-foreground">
          <CalendarRange aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.9} />
          Active season
        </dt>
        <dd className="min-w-0 truncate font-semibold">{data.season?.label ?? "No season yet"}</dd>
      </div>
    </dl>
  );
}

function SeasonMeta({ season }: { season: SeasonView }): ReactNode {
  return (
    <p className="mt-0.5 text-[0.8125rem] tabular-nums text-muted-foreground">
      {formatDate(season.startDate)} to {formatDate(season.endDate)} · {season.timeZone}
    </p>
  );
}

function SeasonRows({ data }: { data: TeamPageTeam }): ReactNode {
  if (data.seasons.length < 2) {
    if (data.season === undefined) return null;
    return (
      <div className={rowClass}>
        <p className="text-[0.9375rem] font-semibold">{data.season.label}</p>
        <SeasonMeta season={data.season} />
      </div>
    );
  }
  return (
    <nav aria-label="Switch season">
      <ul className="divide-y divide-border">
        {data.seasons.map((season) => {
          const current = season.id === data.season?.id;
          return (
            <li
              className={cn(
                "relative flex items-center justify-between gap-3 hover:bg-muted/50",
                rowClass,
              )}
              key={season.id}
            >
              <div className="min-w-0">
                <a
                  aria-current={current ? "page" : undefined}
                  className="text-[0.9375rem] font-semibold after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:rounded-2xl focus-visible:after:ring-3 focus-visible:after:ring-ring/40"
                  href={teamHref(data.teamId, season.id)}
                >
                  {season.label}
                </a>
                <SeasonMeta season={season} />
              </div>
              {current ? (
                <span className={pillClass("green", "shrink-0")}>
                  <Check aria-hidden="true" className="-ml-0.5 size-3.5" strokeWidth={2.5} />
                  Viewing
                </span>
              ) : (
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                  strokeWidth={1.9}
                />
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function seasonsDescription(data: TeamPageTeam): string | undefined {
  if (data.canManage) return "Pick the season you are working in, or start a new one.";
  return data.seasons.length > 1 ? "Pick the season you want to see." : undefined;
}

function SeasonsSection({ data }: { data: TeamPageTeam }): ReactNode {
  const empty = data.season === undefined;
  return (
    <SectionCard description={seasonsDescription(data)} id="team-seasons" title="Seasons">
      <div className={cn(cardClass, "divide-y divide-border overflow-hidden")}>
        {empty ? (
          <p className={cn(rowClass, "text-sm text-muted-foreground")}>
            {data.canManage
              ? "This team has no season yet. Create one to start a roster and a schedule."
              : "This team has no season yet. A coach will create one."}
          </p>
        ) : (
          <SeasonRows data={data} />
        )}
        {data.canManage ? (
          <div className="p-4 sm:p-5">
            <TeamSeasonFormIsland teamId={data.teamId} />
          </div>
        ) : null}
      </div>
    </SectionCard>
  );
}

function MembersSection({ data }: { data: TeamPageTeam }): ReactNode {
  return (
    <SectionCard
      description={
        data.canDelegate
          ? "Make an adult member a co-coach so they can help run the team."
          : undefined
      }
      id="team-members"
      title={`Members · ${data.members.length}`}
    >
      {data.canDelegate ? (
        <TeamMembersIsland
          members={data.members}
          teamId={data.teamId}
          viewerPersonId={data.viewerPersonId}
        />
      ) : (
        <MemberList members={data.members} viewerPersonId={data.viewerPersonId} />
      )}
    </SectionCard>
  );
}

function InvitationsSection({ data }: { data: TeamPageTeam }): ReactNode {
  if (data.invitations === undefined) return null;
  return (
    <SectionCard
      description="Invite an adult by email. Only the person with that email can accept."
      id="team-invitations"
      title="Invitations"
    >
      <TeamInvitationsIsland invitations={data.invitations} teamId={data.teamId} />
    </SectionCard>
  );
}

function CalendarSection({ data }: { data: TeamPageTeam }): ReactNode {
  return (
    <SectionCard
      description="Subscribe to this team's schedule in Apple Calendar or Google Calendar. The link is private to you."
      id="team-calendar"
      title="Calendar feed"
    >
      <TeamCalendarFeedIsland
        active={data.feedActive}
        quiet={data.invitations !== undefined}
        teamId={data.teamId}
      />
    </SectionCard>
  );
}

function teamDescription(data: TeamPageTeam): string {
  if (data.canDelegate) return "Adults, invitations, seasons, and your calendar feed.";
  if (data.canManage) return "Adults, seasons, and your calendar feed.";
  return "Your team's adults and seasons. Only owners and co-coaches can change them.";
}

function TeamDetails({ data }: { data: TeamPageTeam }): ReactNode {
  return (
    <div>
      <PageHeader context={data.teamName} description={teamDescription(data)} title="Team" />
      <TeamSwitcher data={data} />
      <TeamSummary data={data} />
      <div className="mt-10 space-y-10">
        <MembersSection data={data} />
        <InvitationsSection data={data} />
        <SeasonsSection data={data} />
        <CalendarSection data={data} />
      </div>
    </div>
  );
}

function TeamPage(data: PageProps<typeof load>): ReactNode {
  if (data.state === "signed-out") return <SignedOut />;
  if (data.state === "no-team") return <NoTeam />;
  if (data.state === "not-found") return <TeamNotFound />;
  return <TeamDetails data={data} />;
}

const page: PageDef<"/app/team", TeamPageData> = {
  component: TeamPage,
  load,
  metadata: (data) => ({
    title: data.state === "team" ? `${data.teamName} — Team — Snackday` : "Team — Snackday",
    description: "Your Snackday team: seasons, adult members, invitations, and calendar feed.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
