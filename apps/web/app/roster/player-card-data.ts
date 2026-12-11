import { and, eq } from "@lesto/db";
import type { Db } from "@lesto/db";

import type { AppServices } from "../lib/server/app-services";
import { authenticatedAdult, people } from "../lib/server/identity";
import { participants } from "../lib/server/roster";
import { seasons, teamAccess } from "../lib/server/teams";
import type { LessonServices } from "../lessons/lessons";
import type { PlayerCardEntry } from "../skills/player-card";
import { readSkillCard } from "../skills/skill-card";
import { ageOn, localDateIn } from "./age";
import { rosterHref } from "./roster-data";

export type PlayerCardPageData =
  | { readonly state: "signed-out" }
  | { readonly state: "not-found" }
  | {
      readonly state: "card";
      readonly teamName: string;
      readonly rosterHref: string;
      readonly player: PlayerCardEntry;
      readonly age?: number;
    };

interface CardChild {
  readonly displayName: string | undefined;
  readonly birthDate: string | undefined;
}

async function cardChild(db: Db, participantId: string): Promise<CardChild> {
  const participant = await db
    .select()
    .from(participants)
    .where(eq(participants.id, participantId))
    .get();
  if (participant === undefined) return { displayName: undefined, birthDate: undefined };
  const person = await db.select().from(people).where(eq(people.id, participant.personId)).get();
  return { displayName: person?.displayName, birthDate: participant.birthDate ?? undefined };
}

async function activeSeasonOfTeam(
  db: Db,
  teamId: string,
  seasonId: string | undefined,
): Promise<{ readonly id: string; readonly timeZone: string } | undefined> {
  if (seasonId === undefined) return undefined;
  const season = await db
    .select()
    .from(seasons)
    .where(and(eq(seasons.id, seasonId), eq(seasons.teamId, teamId), eq(seasons.status, "active")))
    .get();
  return season === undefined ? undefined : { id: season.id, timeZone: season.timeZone };
}

export async function loadPlayerCardPage(
  services: AppServices,
  lessons: LessonServices | undefined,
  cookie: string | undefined,
  organizationId: string,
  target: {
    readonly teamId: string | undefined;
    readonly seasonId: string | undefined;
    readonly participantId: string;
  },
): Promise<PlayerCardPageData> {
  const identity = await authenticatedAdult(services.db, services.sessions, cookie);
  if (identity === undefined) return { state: "signed-out" };

  if (lessons === undefined || target.teamId === undefined) return { state: "not-found" };
  const scope = { teamId: target.teamId, organizationId };

  const card = await readSkillCard(lessons, identity.person.id, scope, target.participantId);
  if (!card.ok) return { state: "not-found" };

  const access = await teamAccess(services.db, scope, identity.person.id);
  if (access === undefined) return { state: "not-found" };
  const child = await cardChild(services.db, target.participantId);
  const label = child.displayName ?? "Player";
  const season = await activeSeasonOfTeam(services.db, access.team.id, target.seasonId);
  const age =
    child.birthDate === undefined || season === undefined
      ? undefined
      : ageOn(child.birthDate, localDateIn(services.clock(), season.timeZone));

  return {
    state: "card",
    teamName: access.team.name,
    rosterHref: rosterHref(access.team.id, season?.id),
    ...(age === undefined ? {} : { age }),
    player: {
      participantId: target.participantId,
      label,
      overall: card.value.overall,
      areas: card.value.areas.map(({ area, rating }) => ({ area, rating })),
    },
  };
}
