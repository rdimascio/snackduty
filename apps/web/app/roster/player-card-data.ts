import { and, eq } from "@lesto/db";
import type { Db } from "@lesto/db";

import { ballplayerCard } from "../ballplayer/real-player";
import type { CardViewer } from "../ballplayer/real-player";
import type { PlayerCardData } from "../ballplayer/sample-player";
import type { AppServices } from "../lib/server/app-services";
import { authenticatedAdult, people } from "../lib/server/identity";
import { memberships, participants } from "../lib/server/roster";
import { listAccessibleTeams } from "../lib/server/team-reads";
import { seasons, teamAccess } from "../lib/server/teams";
import { mayManageParticipant, mayReadParticipantCard } from "../lessons/lessons";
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
      readonly collectible: PlayerCardData;
      readonly viewer: CardViewer;
      readonly age?: number;
    };

interface CardChild {
  readonly displayName: string | undefined;
  readonly birthDate: string | undefined;
}

interface CardTarget {
  readonly teamId: string;
  readonly seasonId: string | undefined;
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

async function rosteredActiveSeasonId(
  db: Db,
  teamId: string,
  participantId: string,
): Promise<string | undefined> {
  const rows = await db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.teamId, teamId),
        eq(memberships.memberParticipantId, participantId),
        eq(memberships.memberKind, "participant"),
        eq(memberships.status, "active"),
      ),
    )
    .all();
  for (const seasonId of [...new Set(rows.map((row) => row.seasonId))].sort()) {
    if ((await activeSeasonOfTeam(db, teamId, seasonId)) !== undefined) return seasonId;
  }
  return undefined;
}

async function readableCardTarget(
  db: Db,
  personId: string,
  organizationId: string,
  participantId: string,
): Promise<CardTarget | undefined> {
  for (const { team } of await listAccessibleTeams(db, personId, organizationId)) {
    const scope = { teamId: team.id, organizationId };
    if (await mayReadParticipantCard(db, personId, scope, participantId)) {
      return {
        teamId: team.id,
        seasonId: await rosteredActiveSeasonId(db, team.id, participantId),
      };
    }
  }
  return undefined;
}

async function cardTarget(
  db: Db,
  personId: string,
  organizationId: string,
  target: {
    readonly teamId: string | undefined;
    readonly seasonId: string | undefined;
    readonly participantId: string;
  },
): Promise<CardTarget | undefined> {
  if (target.teamId !== undefined) return { teamId: target.teamId, seasonId: target.seasonId };
  return readableCardTarget(db, personId, organizationId, target.participantId);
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
  if (lessons === undefined) return { state: "not-found" };

  const personId = identity.person.id;
  const resolved = await cardTarget(services.db, personId, organizationId, target);
  if (resolved === undefined) return { state: "not-found" };
  const scope = { teamId: resolved.teamId, organizationId };

  const card = await readSkillCard(lessons, personId, scope, target.participantId);
  if (!card.ok) return { state: "not-found" };

  const access = await teamAccess(services.db, scope, personId);
  if (access === undefined) return { state: "not-found" };
  const child = await cardChild(services.db, target.participantId);
  const label = child.displayName ?? "Player";
  const season = await activeSeasonOfTeam(services.db, access.team.id, resolved.seasonId);
  const now = services.clock();
  const age =
    child.birthDate === undefined || season === undefined
      ? undefined
      : ageOn(child.birthDate, localDateIn(now, season.timeZone));
  const viewer: CardViewer = (await mayManageParticipant(
    services.db,
    personId,
    scope,
    target.participantId,
  ))
    ? "guardian"
    : "coach";

  return {
    state: "card",
    teamName: access.team.name,
    rosterHref: rosterHref(access.team.id, season?.id),
    ...(age === undefined ? {} : { age }),
    viewer,
    collectible: ballplayerCard(
      {
        participantId: target.participantId,
        label,
        teamName: access.team.name,
        viewer,
        card: card.value,
      },
      now,
    ),
    player: {
      participantId: target.participantId,
      label,
      overall: card.value.overall,
      areas: card.value.areas.map(({ area, rating }) => ({ area, rating })),
    },
  };
}
