import type { ReactNode } from "react";

import type { Context, PageDef, PageProps } from "@lesto/web";

import { EmptyState } from "../../../components/states/empty-state";
import { ButtonLink } from "../../../components/ui/button";
import { PageHeader } from "../../../components/ui/page-header";
import { loadDutiesPage } from "../../../duties/duties-data";
import type { DutiesPageData, SeasonChoice } from "../../../duties/duties-data";
import DutiesBoardIsland from "../../../islands/duties-board";
import { appServices } from "../../../lib/server/app-services";
import { requestOrganizationId } from "../../../tenant/tenant";
import { NotFoundState } from "../../not-found";

function selectionValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

const load = async (c: Context<"/app/duties">): Promise<DutiesPageData> => {
  const teamId = selectionValue(c.query("team"));
  const seasonId = selectionValue(c.query("season"));
  const services = appServices(c);
  if (services === undefined) return { state: "signed-out" };
  const data = await loadDutiesPage(
    services,
    c.header("cookie"),
    await requestOrganizationId(services.db, c),
    {
      ...(teamId === undefined ? {} : { teamId }),
      ...(seasonId === undefined ? {} : { seasonId }),
    },
  );
  if (data.state === "not-found") c.status(404);
  return data;
};

function DutiesIntro({
  context,
  description,
}: {
  context?: string;
  description?: string;
}): ReactNode {
  return <PageHeader context={context} description={description} title="Duties" />;
}

function SeasonSwitcher({ choices }: { choices: readonly SeasonChoice[] }): ReactNode {
  if (choices.length === 0) return null;
  return (
    <nav aria-label="Team and season" className="mt-5 flex flex-wrap gap-2">
      {choices.map((choice) => (
        <a
          aria-current={choice.current ? "page" : undefined}
          className="inline-flex min-h-9 items-center rounded-full border border-border bg-card px-3.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground aria-[current=page]:border-transparent aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-accent-foreground"
          href={choice.href}
          key={choice.href}
        >
          {choice.label}
        </a>
      ))}
    </nav>
  );
}

function Duties(data: PageProps<typeof load>): ReactNode {
  if (data.state === "not-found") return <NotFoundState />;

  if (data.state === "signed-out") {
    return (
      <div>
        <DutiesIntro description="Sign in to see who brings snacks and which slots are still open." />
        <div className="mt-8">
          <EmptyState
            description="Duty lists name the adults on a team, so nothing is shown until you sign in."
            title="Signed out"
          />
        </div>
      </div>
    );
  }

  if (data.state === "no-team") {
    return (
      <div>
        <DutiesIntro description="You are signed in, but you are not on a team yet." />
        <div className="mt-8">
          <EmptyState
            action={<ButtonLink href="/app">Go to overview</ButtonLink>}
            description="Join a team from an invitation, or create one, and its duties will appear here."
            title="No team yet"
          />
        </div>
      </div>
    );
  }

  if (data.state === "no-season") {
    return (
      <div>
        <DutiesIntro context={data.teamName} description="No active season" />
        <div className="mt-8">
          <EmptyState
            description="Duties attach to the events of a season. Once the team has a season with events, they appear here."
            title="No season yet"
          />
        </div>
      </div>
    );
  }

  return (
    <div>
      <DutiesIntro
        context={data.teamName}
        description={`${data.seasonLabel} · Snacks and other jobs for every upcoming event`}
      />
      <SeasonSwitcher choices={data.choices} />
      <div className="mt-8">
        {data.board.occurrences.length === 0 ? (
          <EmptyState
            description={
              data.board.canManage
                ? "Add events to this season's schedule, then add a duty slot to each one."
                : "When the coach schedules events with duties, they appear here for you to claim."
            }
            title="No upcoming events"
          />
        ) : (
          <DutiesBoardIsland {...data.board} />
        )}
      </div>
    </div>
  );
}

const page: PageDef<"/app/duties", DutiesPageData> = {
  component: Duties,
  load,
  metadata: () => ({
    title: "Duties — Snackday",
    description: "Snack duty and other team jobs for every upcoming event.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
