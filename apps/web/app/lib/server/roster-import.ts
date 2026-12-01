/**
 * Bulk roster entry from a CSV, as PREVIEW-then-COMMIT.
 *
 * Two endpoints, both owner/manage-authorized through `manageableSeason`
 * (so a read-only adult member is hidden behind the same 404 a stranger gets):
 *
 *   POST /api/teams/:teamId/seasons/:seasonId/roster/import/preview
 *     Body `{ csv: string }`. Parses, maps the header, validates every row, and
 *     answers a per-row VERDICT — writing NOTHING. A file-level problem (an
 *     unreadable CSV, no child-name column, a column that could hold a child's
 *     email address) is a 422 refusal of the whole file.
 *
 *   POST /api/teams/:teamId/seasons/:seasonId/roster/import
 *     Body `{ rows: ImportRow[] }` — the rows the preview returned. Creates the
 *     children and their guardians in ONE guarded batch: all of them, or none.
 *
 * IDEMPOTENCE, stated plainly: the commit holds no server-side draft and issues
 * no ticket. It reads the season's stored child keys (people-identity.ts) and
 * checks every row against BOTH those keys and the rows already processed in
 * this same request, and SKIPS any row that matches. A double-submit therefore
 * finds, on its second pass, that every child it created on the first pass is
 * already rostered — so it creates nothing and answers 200 with `created: 0`
 * instead of 201. No second roster and no token to expire: the duplicate rule
 * the manager already reviewed in the preview is the same rule that makes a
 * replay a no-op. The child key's UNIQUE index (roster-name-keys.ts) is what
 * stops a concurrent write: when one wins it, the batch writes nothing, the
 * commit reads again, and this same check gives the verdict.
 *
 * PRIVACY: a CSV cell may hold a child's name or birth date, so no refusal from
 * this module ever quotes one. Every file-level and row-level problem is
 * reported as a CODE plus a POSITION (source line, column number, field path).
 * Values travel only in the 200 preview body, back to the authorized manager who
 * just uploaded them — and only for rows that are eligible to be committed, so
 * even that body carries nothing for a row the manager cannot act on.
 */

import type { Clock, SessionService as Sessions } from "./application-contracts";
import type { Db, InferRow } from "@lesto/db";
import type { Context, Lesto } from "@lesto/web";
import { guardianRelationshipSchema } from "@snackday/domain";
import { z } from "zod";

import { proofGuard, runGuardedBatch } from "./authorization";
import { chunkedInsert } from "./chunked-insert";
import { isBlankRecord, parseCsv } from "./csv";
import type { CsvRecord } from "./csv";
import { guardedOrChanged, retryGuardedWrite } from "./guarded-retry";
import { authenticatedAdult, people } from "./identity";
import { guardianIdentityKey, storedChildIdentityKey } from "./people-identity";
import {
  activeSeasonChildKeys,
  addParticipantInputSchema,
  attachGuardianInputSchema,
  DEFAULT_GUARDIAN_PERMISSIONS,
  guardianRelationships as guardianRelationshipsTable,
  manageableSeason,
  memberships,
  participants,
  placeholderGuardianRows,
  projectGuardian,
  projectParticipant,
  rosteredChildRows,
  rosterRowVanished,
} from "./roster";
import { isDeadlock, isRosterNameKeyConflict } from "./roster-name-keys";
import { requestTeamScope } from "./teams";

/** How many guardian slots one CSV row may carry. */
export const MAX_GUARDIANS_PER_ROW = 4;
/** How many children one commit may create. Preview refuses a longer file. */
export const MAX_IMPORT_ROWS = 200;

const unauthorized = { error: "authentication required" } as const;
const teamNotFound = { error: "team not found" } as const;
/**
 * A deadlock victim's first retry starts while the winner is still committing,
 * so it can lose once more on the winner's key; the second retry sees the
 * committed rows and gives the normal verdicts.
 */
const IMPORT_RACE_RETRIES = 2;
const IMPORT_ATTEMPTS = 1 + IMPORT_RACE_RETRIES;
const rosterChangedDuringImport = {
  error: "The roster changed during this import. Preview the file again.",
  code: "roster_changed",
} as const;

/**
 * One row's committable shape. The child half IS the single-add endpoint's
 * schema and the guardian half IS the attach endpoint's, minus `permissions` —
 * an imported guardian always gets the shared default, so a bulk upload can
 * never widen a grant the single-add path would not have given.
 */
const importGuardianSchema = attachGuardianInputSchema.omit({ permissions: true });

export const importRowSchema = addParticipantInputSchema.extend({
  guardians: z.array(importGuardianSchema).max(MAX_GUARDIANS_PER_ROW),
});
export type ImportRow = z.infer<typeof importRowSchema>;

export const importPreviewInputSchema = z.strictObject({ csv: z.string() });

/**
 * The commit body is validated in two steps on purpose: this schema checks only
 * the CONTAINER (an array, bounded), and each row is then parsed individually so
 * a bad row becomes a coded, value-free 422 instead of a framework validation
 * error carrying the raw input.
 */
export const importCommitInputSchema = z.strictObject({
  rows: z.array(z.unknown()).max(MAX_IMPORT_ROWS),
});

// ---------------------------------------------------------------------------
// Header mapping
// ---------------------------------------------------------------------------

/**
 * A header cell reduced to its comparable form: lower-cased with every
 * non-alphanumeric character dropped, so `Guardian 1 Name`, `guardian_1_name`,
 * and `Guardian1Name` are one column.
 */
function normalizeHeader(header: string): string {
  return header
    .normalize("NFC")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/gu, "");
}

const CHILD_NAME_HEADERS = new Set([
  "childname",
  "child",
  "participantname",
  "participant",
  "playername",
  "player",
  "name",
]);
const BIRTH_DATE_HEADERS = new Set(["birthdate", "dob", "dateofbirth", "birthday"]);

/** The header vocabulary echoed back with a refusal, so the fix is obvious. */
export const EXPECTED_IMPORT_HEADERS = [
  "child_name",
  "birth_date (optional, YYYY-MM-DD)",
  "guardian1_name",
  "guardian1_relationship (parent | guardian | caregiver | other)",
  "guardian2_name",
  "guardian2_relationship",
] as const;

/**
 * A column whose name is qualified with an explicit ADULT ROLE is allowed to
 * exist (and is then ignored — Snackday stores no adult email yet). Anything
 * else that looks like an address is treated as possibly a CHILD's and refuses
 * the file: a header alone cannot prove whose address a column holds, and for a
 * child the only acceptable default is refusal. Deliberately NOT on this list:
 * `contact`, which reads as an adult's in a roster export but is not a role and
 * cannot be relied on to be one.
 */
const ADULT_QUALIFIERS = ["guardian", "parent", "caregiver", "adult"] as const;

function looksLikeEmailColumn(normalized: string): boolean {
  return normalized.includes("email") || normalized.includes("mail");
}

function isAdultQualified(normalized: string): boolean {
  return ADULT_QUALIFIERS.some((qualifier) => normalized.startsWith(qualifier));
}

function guardianSlot(normalized: string, suffix: readonly string[]): number | undefined {
  for (const prefix of ["guardian", "parent"]) {
    for (const tail of suffix) {
      if (!normalized.startsWith(prefix) || !normalized.endsWith(tail)) continue;
      const middle = normalized.slice(prefix.length, normalized.length - tail.length);
      if (middle === "" && tail !== "") return 1;
      if (/^\d+$/u.test(middle)) return Number.parseInt(middle, 10);
    }
  }
  return undefined;
}

interface HeaderMapping {
  readonly childName: number;
  readonly birthDate: number | undefined;
  /** Slot number → the column indexes carrying that guardian's name/label. */
  readonly guardians: readonly { slot: number; name: number; relationship: number | undefined }[];
  /** 1-based positions of columns this import does not read. */
  readonly ignoredColumns: readonly number[];
}

export type ImportRejection = {
  readonly error: string;
  readonly code: string;
  readonly line?: number;
  readonly column?: number;
  readonly expectedColumns?: readonly string[];
};

type HeaderResult =
  | { readonly ok: true; readonly mapping: HeaderMapping }
  | { readonly ok: false; readonly rejection: ImportRejection };

function mapHeader(record: CsvRecord): HeaderResult {
  let childName: number | undefined;
  let birthDate: number | undefined;
  const guardianNames = new Map<number, number>();
  const guardianRelationships = new Map<number, number>();
  const ignoredColumns: number[] = [];

  for (const [index, raw] of record.fields.entries()) {
    const normalized = normalizeHeader(raw);
    const column = index + 1;

    if (looksLikeEmailColumn(normalized) && !isAdultQualified(normalized)) {
      // The product invariant, enforced at the door: a child has no email
      // address in Snackday, so a file that might carry one is never read at
      // all. The column POSITION is named; its text never is.
      return {
        ok: false,
        rejection: {
          error:
            "This file has a column that may hold a child's email address. Children never have " +
            "an email address in Snackday — remove that column and upload again.",
          code: "child_email_column",
          column,
          expectedColumns: EXPECTED_IMPORT_HEADERS,
        },
      };
    }

    if (normalized === "" || looksLikeEmailColumn(normalized)) {
      ignoredColumns.push(column);
      continue;
    }
    if (childName === undefined && CHILD_NAME_HEADERS.has(normalized)) {
      childName = index;
      continue;
    }
    if (birthDate === undefined && BIRTH_DATE_HEADERS.has(normalized)) {
      birthDate = index;
      continue;
    }

    const relationshipSlot = guardianSlot(normalized, ["relationship", "rel", "role"]);
    if (relationshipSlot !== undefined && !guardianRelationships.has(relationshipSlot)) {
      guardianRelationships.set(relationshipSlot, index);
      continue;
    }
    const nameSlot = guardianSlot(normalized, ["name", ""]);
    if (nameSlot !== undefined && !guardianNames.has(nameSlot)) {
      guardianNames.set(nameSlot, index);
      continue;
    }

    ignoredColumns.push(column);
  }

  if (childName === undefined) {
    return {
      ok: false,
      rejection: {
        error: "This file has no column naming the child. Add a `child_name` column and try again.",
        code: "missing_child_name_column",
        line: record.line,
        expectedColumns: EXPECTED_IMPORT_HEADERS,
      },
    };
  }

  const guardians = [...guardianNames.entries()]
    .map(([slot, name]) => ({ slot, name, relationship: guardianRelationships.get(slot) }))
    .filter((guardian) => guardian.slot <= MAX_GUARDIANS_PER_ROW)
    .sort((left, right) => left.slot - right.slot);

  return { ok: true, mapping: { childName, birthDate, guardians, ignoredColumns } };
}

// ---------------------------------------------------------------------------
// Row verdicts
// ---------------------------------------------------------------------------

export type RowVerdict = "valid" | "duplicate_in_file" | "duplicate_in_roster" | "invalid";

/** A validation problem, as a FIELD PATH and a CODE — never a value. */
export interface RowIssue {
  readonly field: string;
  readonly code: string;
}

export interface PreviewRow {
  /** 1-based source line the row started on, so a manager can find it. */
  readonly line: number;
  readonly verdict: RowVerdict;
  /** The line this row duplicates, for a `duplicate_in_file` verdict. */
  readonly duplicateOfLine?: number;
  readonly issues?: readonly RowIssue[];
  /** Present only for rows that could be committed — never for `invalid`. */
  readonly row?: ImportRow;
}

const RELATIONSHIP_LABELS = new Set(guardianRelationshipSchema.shape.relationship.options);
// A guardian named without a label is a guardian, literally: the neutral member
// of the enum, chosen rather than guessed, and shown in the preview before
// anything is written.
const DEFAULT_RELATIONSHIP = "guardian";

function cell(record: CsvRecord, index: number | undefined): string {
  return index === undefined ? "" : (record.fields[index] ?? "").trim();
}

function issuesOf(error: z.ZodError): RowIssue[] {
  return error.issues.map((issue) => ({
    field: issue.path.length === 0 ? "row" : issue.path.join("."),
    code: issue.code,
  }));
}

/**
 * One CSV record read as a candidate row. Structural problems the record shape
 * itself creates (a relationship label we do not know, a guardian label with no
 * name) become issues here; everything else is decided by the shared Zod
 * schemas, so import and single-add cannot disagree about what is valid.
 */
function readRow(record: CsvRecord, mapping: HeaderMapping): PreviewRow {
  const issues: RowIssue[] = [];
  const guardians: { displayName: string; relationship: string }[] = [];

  for (const [slotIndex, guardian] of mapping.guardians.entries()) {
    const displayName = cell(record, guardian.name);
    const rawRelationship = cell(record, guardian.relationship).toLowerCase();
    if (displayName === "" && rawRelationship === "") continue;

    const field = `guardians.${slotIndex}`;
    if (displayName === "") {
      issues.push({ field: `${field}.displayName`, code: "required" });
      continue;
    }
    if (rawRelationship !== "" && !RELATIONSHIP_LABELS.has(rawRelationship as never)) {
      issues.push({ field: `${field}.relationship`, code: "unknown_relationship" });
      continue;
    }
    guardians.push({
      displayName,
      relationship: rawRelationship === "" ? DEFAULT_RELATIONSHIP : rawRelationship,
    });
  }

  const birthDate = cell(record, mapping.birthDate);
  const candidate = {
    displayName: cell(record, mapping.childName),
    ...(birthDate === "" ? {} : { birthDate }),
    guardians,
  };
  const parsed = importRowSchema.safeParse(candidate);
  if (!parsed.success) issues.push(...issuesOf(parsed.error));

  if (issues.length > 0 || !parsed.success) {
    return { line: record.line, verdict: "invalid", issues };
  }

  return { line: record.line, verdict: "valid", row: parsed.data };
}

export interface PreviewSummary {
  readonly rows: number;
  readonly valid: number;
  readonly duplicateInFile: number;
  readonly duplicateInRoster: number;
  readonly invalid: number;
}

export interface ImportPreview {
  readonly summary: PreviewSummary;
  readonly rows: readonly PreviewRow[];
  readonly ignoredColumns: readonly number[];
}

type PreviewResult =
  | { readonly ok: true; readonly preview: ImportPreview }
  | { readonly ok: false; readonly rejection: ImportRejection };

/**
 * The whole read-only half: text in, verdicts out, no database access except the
 * stored child keys already on the roster (`activeSeasonChildKeys`, which the
 * caller supplies, having already authorized the team and season). The commit
 * judges each row by the same stored key.
 */
export async function previewImport(
  csv: string,
  existingKeys: ReadonlySet<string>,
): Promise<PreviewResult> {
  const parsed = parseCsv(csv);
  if (!parsed.ok) {
    return {
      ok: false,
      rejection: {
        error: parsed.error.message,
        code: parsed.error.code,
        ...(parsed.error.line === undefined ? {} : { line: parsed.error.line }),
        ...(parsed.error.field === undefined ? {} : { column: parsed.error.field }),
      },
    };
  }

  const records = parsed.records.filter((record) => !isBlankRecord(record));
  const [header, ...dataRecords] = records;
  if (header === undefined) {
    return {
      ok: false,
      rejection: {
        error: "This file has no rows. Export a header row plus one row per child.",
        code: "empty_file",
        expectedColumns: EXPECTED_IMPORT_HEADERS,
      },
    };
  }

  const mapped = mapHeader(header);
  if (!mapped.ok) return mapped;

  if (dataRecords.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      rejection: {
        error: `This file has more than the ${MAX_IMPORT_ROWS} children one import accepts. Split it and upload again.`,
        code: "too_many_rows",
      },
    };
  }

  const readRows = dataRecords.map((record) => readRow(record, mapped.mapping));
  const keys = await Promise.all(
    readRows.map((read) => (read.row === undefined ? undefined : storedChildIdentityKey(read.row))),
  );
  const firstLineByKey = new Map<string, number>();
  const rows = readRows.map((read, index): PreviewRow => {
    const key = keys[index];
    if (key === undefined) return read;

    const firstLine = firstLineByKey.get(key);
    if (firstLine !== undefined) {
      return { ...read, verdict: "duplicate_in_file", duplicateOfLine: firstLine };
    }
    firstLineByKey.set(key, read.line);

    return existingKeys.has(key) ? { ...read, verdict: "duplicate_in_roster" } : read;
  });

  const count = (verdict: RowVerdict) => rows.filter((row) => row.verdict === verdict).length;

  return {
    ok: true,
    preview: {
      summary: {
        rows: rows.length,
        valid: count("valid"),
        duplicateInFile: count("duplicate_in_file"),
        duplicateInRoster: count("duplicate_in_roster"),
        invalid: count("invalid"),
      },
      rows,
      ignoredColumns: mapped.mapping.ignoredColumns,
    },
  };
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

async function previewRosterImport(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/roster/import/preview">,
  db: Db,
  sessions: Sessions,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(importPreviewInputSchema);
  const target = await manageableSeason(
    db,
    { ...(await requestTeamScope(db, c, c.param("teamId"))), seasonId: c.param("seasonId") },
    identity.person.id,
  );
  if (target === undefined) return c.json(teamNotFound, 404);

  const existingKeys = await activeSeasonChildKeys(db, target.season.id);
  const result = await previewImport(input.csv, existingKeys);

  return result.ok ? c.json(result.preview) : c.json(result.rejection, 422);
}

export type CommitOutcome = "created" | "duplicate_in_payload" | "duplicate_in_roster";

interface CommitRow {
  readonly index: number;
  readonly outcome: CommitOutcome;
  readonly participant?: ReturnType<typeof projectParticipant>;
  readonly guardians?: readonly ReturnType<typeof projectGuardian>[];
}

/** The rows one commit writes and the answer it gives, all decided before the batch. */
interface ImportPlan {
  readonly results: readonly CommitRow[];
  readonly people: readonly InferRow<typeof people>[];
  readonly participants: readonly InferRow<typeof participants>[];
  readonly memberships: readonly InferRow<typeof memberships>[];
  readonly guardianRelationships: readonly InferRow<typeof guardianRelationshipsTable>[];
}

/**
 * Decide every row of one commit in JS: a row whose stored child key repeats an
 * earlier row is `duplicate_in_payload`, one whose key an active membership of
 * the season already holds is `duplicate_in_roster`, and every other row is
 * built with its guardians, each named guardian and relationship once.
 */
async function planImport(
  target: { readonly teamId: string; readonly seasonId: string },
  rows: readonly ImportRow[],
  childKeys: readonly string[],
  rostered: ReadonlySet<string>,
  now: string,
): Promise<ImportPlan> {
  const seen = new Set<string>();
  const plan = {
    results: [] as CommitRow[],
    people: [] as InferRow<typeof people>[],
    participants: [] as InferRow<typeof participants>[],
    memberships: [] as InferRow<typeof memberships>[],
    guardianRelationships: [] as InferRow<typeof guardianRelationshipsTable>[],
  };

  for (const [index, row] of rows.entries()) {
    const key = childKeys[index];
    if (key === undefined) throw new Error("Every import row needs its stored child key.");
    if (seen.has(key)) {
      plan.results.push({ index, outcome: "duplicate_in_payload" });
      continue;
    }
    seen.add(key);
    if (rostered.has(key)) {
      plan.results.push({ index, outcome: "duplicate_in_roster" });
      continue;
    }

    const child = rosteredChildRows(target, row, key, now);
    plan.people.push(child.person);
    plan.participants.push(child.participant);
    plan.memberships.push(child.membership);

    const namedGuardians = new Set<string>();
    const guardians = [];
    for (const guardian of row.guardians) {
      const guardianKey = guardianIdentityKey(guardian);
      if (namedGuardians.has(guardianKey)) continue;
      namedGuardians.add(guardianKey);

      const attached = await placeholderGuardianRows(
        child.participant.id,
        { ...guardian, permissions: DEFAULT_GUARDIAN_PERMISSIONS },
        now,
      );
      plan.people.push(attached.person);
      plan.guardianRelationships.push(attached.edge);
      guardians.push(projectGuardian(attached.edge, attached.person));
    }

    plan.results.push({
      index,
      outcome: "created",
      participant: projectParticipant(child.participant, child.person),
      guardians,
    });
  }

  return plan;
}

/** Every insert of one commit, parents first, each statement within D1's bound parameter limit. */
function importInserts(plan: ImportPlan) {
  return [
    ...chunkedInsert(people, plan.people),
    ...chunkedInsert(participants, plan.participants),
    ...chunkedInsert(memberships, plan.memberships),
    ...chunkedInsert(guardianRelationshipsTable, plan.guardianRelationships),
  ];
}

/** Whether `error` is an import losing a name key race, or a Postgres deadlock between two imports. */
function lostImportRace(error: unknown): boolean {
  return isRosterNameKeyConflict(error) || isDeadlock(error);
}

async function commitRosterImport(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/roster/import">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(importCommitInputSchema);
  const parsedRows = input.rows.map((row) => importRowSchema.safeParse(row));
  const invalid = parsedRows.flatMap((parsed, index) =>
    parsed.success ? [] : [{ index, issues: issuesOf(parsed.error) }],
  );
  if (invalid.length > 0) {
    // Coded and positional: the caller learns WHICH row and WHICH field, and the
    // payload carries not one character of what those fields held.
    return c.json(
      {
        error: "Some rows are not valid. Preview the file again and commit the rows it returns.",
        code: "invalid_rows",
        rows: invalid,
      },
      422,
    );
  }
  const rows = parsedRows.flatMap((parsed) => (parsed.success ? [parsed.data] : []));

  const scope = {
    ...(await requestTeamScope(db, c, c.param("teamId"))),
    seasonId: c.param("seasonId"),
  };
  const childKeys = await Promise.all(rows.map((row) => storedChildIdentityKey(row)));
  let lostRace = false;
  const result = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      lostRace = false;
      const target = await manageableSeason(db, scope, actor.person.id);
      if (target === undefined) return null;

      const plan = await planImport(
        { teamId: target.team.id, seasonId: target.season.id },
        rows,
        childKeys,
        await activeSeasonChildKeys(db, target.season.id),
        new Date(clock()).toISOString(),
      );
      const changed = await guardedOrChanged(
        () => runGuardedBatch(db, proofGuard(...target.proofs), importInserts(plan)),
        (error) => {
          lostRace = lostImportRace(error);
          return lostRace || rosterRowVanished(error);
        },
      );
      return changed ?? plan.results;
    },
    IMPORT_ATTEMPTS,
  );

  if (!result.done) {
    if (result.kind === "unauthenticated") return c.json(unauthorized, 401);
    return lostRace ? c.json(rosterChangedDuringImport, 409) : c.json(teamNotFound, 404);
  }
  const outcome = result.value;
  if (outcome === null) return c.json(teamNotFound, 404);

  const created = outcome.filter((row) => row.outcome === "created").length;

  // 201 only when something was actually created; a replay answers 200 with
  // `created: 0`, which is the idempotence contract made observable.
  return c.json(
    {
      summary: {
        requested: rows.length,
        created,
        skipped: outcome.length - created,
      },
      rows: outcome,
    },
    created > 0 ? 201 : 200,
  );
}

export function registerRosterImportRoutes(
  app: Lesto,
  db: Db,
  sessions: Sessions,
  clock: Clock = Date.now,
) {
  return app
    .post("/api/teams/:teamId/seasons/:seasonId/roster/import/preview", (c) =>
      previewRosterImport(c, db, sessions),
    )
    .post("/api/teams/:teamId/seasons/:seasonId/roster/import", (c) =>
      commitRosterImport(c, db, sessions, clock),
    );
}
