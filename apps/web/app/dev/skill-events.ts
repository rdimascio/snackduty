import type { Db } from "@lesto/db";
import type { Context, Lesto } from "@lesto/web";
import { skillEventSchema, taxonomyV0 } from "@snackday/skill-engine";
import type { SkillEvent } from "@snackday/skill-engine";

import type { Clock, SessionService as Sessions } from "../lib/server/application-contracts";
import { EvidenceChangedError, proofGuard, runGuardedBatch } from "../lib/server/authorization";
import { EVIDENCE_CHANGED, retryGuardedWrite } from "../lib/server/guarded-retry";
import { authenticatedAdult } from "../lib/server/identity";
import { requestTeamScope, teamAccess } from "../lib/server/teams";
import type { TeamScope } from "../lib/server/teams";
import { isForeignKeyViolation, isUniqueViolation } from "../lib/server/unique-violation";
import { participantManageProof } from "../lessons/lessons";
import {
  firstTakenIndex,
  isCheckPassedShapedId,
  planSkillEvents,
  playerIdFor,
  SKILL_EVENTS_PRIMARY_KEY,
  skillEventInserts,
} from "../skills/skill-events";
import { seedEventIdStem } from "./seed-event-ids";

export const DEV_SKILL_EVENTS_PATH =
  "/api/dev/teams/:teamId/participants/:participantId/skill-events";
export const DEV_SKILL_EVENTS_MAX_BATCH = 100;

export interface DevSkillEventOptions {
  readonly enabled: boolean;
  readonly db: Db;
  readonly sessions: Sessions;
  readonly clock: Clock;
}

type BatchResult =
  | { readonly ok: true; readonly events: readonly SkillEvent[] }
  | { readonly ok: false; readonly error: string };

const knownSkills = new Set<string>(taxonomyV0.skills.map((skill) => skill.id));

function invalidEvent(index: number, reason: string): BatchResult {
  return { ok: false, error: `event ${index} ${reason}` };
}

export function parseDevSkillEventBatch(
  body: unknown,
  participantId: string,
  nowMs: number,
): BatchResult {
  if (!Array.isArray(body) || body.length === 0) {
    return { ok: false, error: "request body must be a non-empty array of skill events" };
  }
  if (body.length > DEV_SKILL_EVENTS_MAX_BATCH) {
    return { ok: false, error: `batch exceeds ${DEV_SKILL_EVENTS_MAX_BATCH} events` };
  }
  const playerId = playerIdFor(participantId);
  const idStem = seedEventIdStem(participantId);
  const ids = new Set<string>();
  const events: SkillEvent[] = [];
  for (const [index, candidate] of body.entries()) {
    const parsed = skillEventSchema.safeParse(candidate);
    if (!parsed.success) return invalidEvent(index, "is not a valid skill.events/v0 event");
    const event = parsed.data;
    if ("skill" in event && !knownSkills.has(event.skill)) {
      return invalidEvent(index, "names an unknown skill");
    }
    if (event.playerId !== playerId) return invalidEvent(index, "belongs to another player");
    if (!event.id.startsWith(idStem) && !isCheckPassedShapedId(event.id)) {
      return invalidEvent(index, "has an id outside this player's seed id range");
    }
    if (Date.parse(event.occurredAt) > nowMs) return invalidEvent(index, "occurs in the future");
    if (ids.has(event.id)) return invalidEvent(index, "repeats an event id");
    ids.add(event.id);
    events.push(event);
  }
  return { ok: true, events };
}

type SeedOutcome =
  | { readonly kind: "team_not_found" }
  | { readonly kind: "participant_not_found" }
  | { readonly kind: "invalid"; readonly error: string }
  | { readonly kind: "conflict"; readonly index: number }
  | { readonly kind: "recorded"; readonly recorded: number; readonly duplicates: number };

const lostInsertRace = (error: unknown) =>
  isUniqueViolation(error, SKILL_EVENTS_PRIMARY_KEY.table, SKILL_EVENTS_PRIMARY_KEY.index);

const childErased = (error: unknown) =>
  isForeignKeyViolation(error, [SKILL_EVENTS_PRIMARY_KEY.table]);

/** The event a lost insert race took, kept so the re-authorized attempt answers its 409. */
interface InsertRace {
  takenIndex: number | undefined;
}

async function seedOnce(
  c: Context<typeof DEV_SKILL_EVENTS_PATH>,
  options: DevSkillEventOptions,
  scope: TeamScope,
  personId: string,
  race: InsertRace,
): Promise<SeedOutcome | typeof EVIDENCE_CHANGED> {
  const { db } = options;
  const participantId = c.param("participantId");
  const access = await teamAccess(db, scope, personId);
  if (access === undefined) return { kind: "team_not_found" };
  const participantProof = await participantManageProof(db, personId, scope, participantId);
  if (participantProof === undefined) return { kind: "participant_not_found" };
  if (race.takenIndex !== undefined) return { kind: "conflict", index: race.takenIndex };
  const nowMs = options.clock();
  const batch = parseDevSkillEventBatch(c.req.body, participantId, nowMs);
  if (!batch.ok) return { kind: "invalid", error: batch.error };
  const plan = await planSkillEvents(db, participantId, batch.events);
  if (!plan.ok) return { kind: "conflict", index: plan.conflictIndex };
  const recorded: SeedOutcome = {
    kind: "recorded",
    recorded: plan.fresh.length,
    duplicates: plan.duplicates,
  };
  if (plan.fresh.length === 0) return recorded;
  try {
    await runGuardedBatch(
      db,
      proofGuard(access.proof, participantProof),
      skillEventInserts(participantId, plan.fresh, nowMs),
    );
  } catch (error) {
    if (error instanceof EvidenceChangedError || childErased(error)) return EVIDENCE_CHANGED;
    if (!lostInsertRace(error)) throw error;
    race.takenIndex = await firstTakenIndex(db, plan.fresh);
    return EVIDENCE_CHANGED;
  }
  return recorded;
}

async function seedSkillEvents(
  c: Context<typeof DEV_SKILL_EVENTS_PATH>,
  options: DevSkillEventOptions,
) {
  const { db, sessions } = options;
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json({ error: "authentication required" }, 401);
  const scope = await requestTeamScope(db, c, c.param("teamId"));
  const race: InsertRace = { takenIndex: undefined };
  const result = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    (actor) => seedOnce(c, options, scope, actor.person.id, race),
  );
  if (!result.done) {
    return result.kind === "unauthenticated"
      ? c.json({ error: "authentication required" }, 401)
      : c.json({ error: "team not found" }, 404);
  }
  const outcome = result.value;
  switch (outcome.kind) {
    case "team_not_found":
      return c.json({ error: "team not found" }, 404);
    case "participant_not_found":
      return c.json({ error: "participant not found" }, 404);
    case "invalid":
      return c.json({ error: outcome.error }, 400);
    case "conflict":
      return c.json(
        { error: `event ${outcome.index} conflicts with an existing or reserved event id` },
        409,
      );
    case "recorded":
      return c.json({ recorded: outcome.recorded, duplicates: outcome.duplicates });
  }
}

export function registerDevSkillEventRoutes(app: Lesto, options: DevSkillEventOptions): Lesto {
  if (!options.enabled) return app;
  if (options.sessions.mode !== "development") {
    throw new Error("Development skill event seeding requires development session services.");
  }
  return app.post(DEV_SKILL_EVENTS_PATH, (c) => seedSkillEvents(c, options));
}
