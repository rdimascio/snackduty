import type { ReactNode } from "react";

import type { Context, PageDef } from "@lesto/web";

import { PlayerCard } from "../../../../ballplayer/player-card";
import { EmptyState } from "../../../../components/states/empty-state";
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

type CardData = Extract<PlayerCardPageData, { state: "card" }>;

function ratingsNote(data: CardData): string {
  if (data.player.areas.length === 0) {
    return "No drills or lessons are scored yet. Ratings fill in as this player trains.";
  }
  return "Ratings grow as this player finishes drills and lessons.";
}

function viewerNote(data: CardData): string {
  return data.viewer === "coach"
    ? "You coach this player, so this card is read only. Only a guardian can add to it."
    : "Lessons your player finishes at home add to this card.";
}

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
    <div className="max-w-4xl">
      <a
        className="inline-flex min-h-9 items-center text-sm font-semibold text-muted-foreground hover:text-foreground"
        href={data.rosterHref}
      >
        ← Back to the {data.teamName} roster
      </a>
      <PageHeader
        className="mt-2"
        context={
          data.age === undefined ? data.teamName : `${data.teamName} · Age ${String(data.age)}`
        }
        title={data.player.label}
      />
      <div className="mt-6 grid items-start gap-8 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)] lg:gap-10">
        <section
          aria-label="Player card"
          className="card-surface flex justify-center lg:sticky lg:top-6"
        >
          <PlayerCard player={data.collectible} />
        </section>
        <section aria-labelledby="skill-breakdown-title" className="min-w-0">
          <h2 className="sr-only" id="skill-breakdown-title">
            Skill breakdown
          </h2>
          <PlayerCardList players={[data.player]} showName={false} />
          <p className="mt-3 text-[0.8125rem] leading-5 text-muted-foreground">
            {ratingsNote(data)} {viewerNote(data)}
          </p>
        </section>
      </div>
    </div>
  );
}

const page: PageDef<"/app/roster/:participantId", PlayerCardPageData> = {
  component: PlayerCardPage,
  load,
  metadata: () => ({
    title: "Player card — Snackday",
    description: "A player's collectible card and skill ratings.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
