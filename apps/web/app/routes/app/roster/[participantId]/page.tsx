import type { ReactNode } from "react";

import type { Context, PageDef } from "@lesto/web";

import { EmptyState } from "../../../../components/states/empty-state";
import { Avatar } from "../../../../components/ui/avatar";
import { PageHeader } from "../../../../components/ui/page-header";
import { appServices } from "../../../../lib/server/app-services";
import { lessonServicesFrom } from "../../../../lessons/lessons";
import { loadPlayerCardPage } from "../../../../roster/player-card-data";
import type { PlayerCardPageData } from "../../../../roster/player-card-data";
import { PlayerCardList } from "../../../../skills/player-card";
import { requestOrganizationId } from "../../../../tenant/tenant";
import { NotFoundState } from "../../../not-found";

const load = async (c: Context<"/app/roster/:participantId">): Promise<PlayerCardPageData> => {
  const services = appServices(c);
  if (services === undefined) return { state: "signed-out" };
  const data = await loadPlayerCardPage(
    services,
    lessonServicesFrom(c),
    c.header("cookie"),
    await requestOrganizationId(services.db, c),
    {
      teamId: c.query("team"),
      seasonId: c.query("season"),
      participantId: c.param("participantId"),
    },
  );
  if (data.state === "not-found") c.status(404);
  return data;
};

function PlayerCardPage(data: PlayerCardPageData): ReactNode {
  if (data.state === "not-found") return <NotFoundState />;
  if (data.state === "signed-out") {
    return (
      <div>
        <PageHeader title="Player card" />
        <div className="mt-8">
          <EmptyState
            description="Player cards are private to a child's guardians and coaches, so nothing is shown until you sign in."
            title="Signed out"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-2xl">
      <a
        className="inline-flex min-h-9 items-center text-sm font-semibold text-muted-foreground hover:text-foreground"
        href={data.rosterHref}
      >
        ← Back to the {data.teamName} roster
      </a>
      <header className="mt-3 flex items-center gap-4">
        <Avatar className="size-16 text-lg" name={data.player.label} size="lg" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-muted-foreground">{data.teamName}</p>
          <h1 className="mt-0.5 break-words font-display text-[1.75rem] font-bold leading-tight tracking-tight sm:text-[2rem]">
            {data.player.label}
          </h1>
          {data.age === undefined ? null : (
            <p className="mt-1 text-[0.9375rem] tabular-nums text-muted-foreground">
              Age {data.age}
            </p>
          )}
        </div>
      </header>
      <section aria-label="Player card" className="mt-6">
        <PlayerCardList players={[data.player]} showName={false} />
        <p className="mt-3 text-[0.8125rem] leading-5 text-muted-foreground">
          {data.player.areas.length === 0
            ? "No drills or lessons are scored yet. Ratings fill in as this player trains."
            : "Ratings grow as this player finishes drills and lessons."}
        </p>
      </section>
    </div>
  );
}

const page: PageDef<"/app/roster/:participantId", PlayerCardPageData> = {
  component: PlayerCardPage,
  load,
  metadata: () => ({
    title: "Player card — Snackday",
    description: "A player's skill ratings, read-only.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
