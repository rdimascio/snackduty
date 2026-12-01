import ts from "typescript";

import { ownerName } from "./d1-write-scan";

export type TeamReadKind = "from" | "join";

export interface TeamReadSite {
  readonly file: string;
  readonly line: number;
  readonly kind: TeamReadKind;
  readonly owner: string;
  readonly scoped: boolean;
}

/** `file#enclosing function` of a team read that may run without an organization filter, mapped to why. */
export type TeamReadAllowlist = Readonly<Record<string, string>>;

const TEAMS_TABLE = "teams";
const ORGANIZATION_COLUMN = "organizationId";
const FROM_METHOD = "from";
const WHERE_METHOD = "where";
const JOIN_METHODS: ReadonlySet<string> = new Set([
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "join",
]);
const EQUALS = "eq";
const ALL_OF = "and";

function calleeName(call: ts.CallExpression): string | undefined {
  return ts.isIdentifier(call.expression) ? call.expression.text : undefined;
}

function isTeamsIdentifier(node: ts.Node | undefined): boolean {
  return node !== undefined && ts.isIdentifier(node) && node.text === TEAMS_TABLE;
}

function isOrganizationColumn(node: ts.Node | undefined): boolean {
  return (
    node !== undefined &&
    ts.isPropertyAccessExpression(node) &&
    isTeamsIdentifier(node.expression) &&
    node.name.text === ORGANIZATION_COLUMN
  );
}

/** `eq(teams.organizationId, …)`, alone or as a direct term of a (nested) `and(…)`. */
function scopesOrganization(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const name = calleeName(node);
  if (name === EQUALS)
    return node.arguments.length === 2 && isOrganizationColumn(node.arguments[0]);
  if (name === ALL_OF) return node.arguments.some(scopesOrganization);
  return false;
}

function methodCall(node: ts.Node, methods: ReadonlySet<string>): ts.CallExpression | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  return ts.isPropertyAccessExpression(callee) && methods.has(callee.name.text) ? node : undefined;
}

/** The query-builder calls chained after `call`: `.from(teams).where(…).get()` yields where and get. */
function chainedCalls(call: ts.CallExpression): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  let current: ts.Expression = call;
  while (
    ts.isPropertyAccessExpression(current.parent) &&
    current.parent.expression === current &&
    ts.isCallExpression(current.parent.parent) &&
    current.parent.parent.expression === current.parent
  ) {
    current = current.parent.parent;
    calls.push(current);
  }
  return calls;
}

function chainIsScoped(call: ts.CallExpression): boolean {
  return chainedCalls(call).some((chained) => {
    const callee = chained.expression;
    const [filter] = chained.arguments;
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === WHERE_METHOD &&
      chained.arguments.length === 1 &&
      filter !== undefined &&
      scopesOrganization(filter)
    );
  });
}

const FROM: ReadonlySet<string> = new Set([FROM_METHOD]);

function siteKind(node: ts.Node): { kind: TeamReadKind; scoped: boolean } | undefined {
  const from = methodCall(node, FROM);
  if (from !== undefined && isTeamsIdentifier(from.arguments[0])) {
    return { kind: "from", scoped: chainIsScoped(from) };
  }
  const join = methodCall(node, JOIN_METHODS);
  if (join !== undefined && isTeamsIdentifier(join.arguments[0])) {
    return { kind: "join", scoped: false };
  }
  return undefined;
}

/** Every `.from(teams)` and join on `teams` in one source file, and whether its `where` names the organization. */
export function scanTeamReads(file: string, text: string): TeamReadSite[] {
  const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind);
  const sites: TeamReadSite[] = [];
  const visit = (node: ts.Node) => {
    const found = siteKind(node);
    if (found !== undefined) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      sites.push({ file, line: line + 1, owner: ownerName(node), ...found });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

const readKey = (site: TeamReadSite) => `${site.file}#${site.owner}`;

function unscopedReadsPerKey(sites: readonly TeamReadSite[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const site of sites) {
    if (!site.scoped) counts.set(readKey(site), (counts.get(readKey(site)) ?? 0) + 1);
  }
  return counts;
}

/**
 * Team reads with no organization filter and no allowlist entry. An entry
 * covers its function only while that function holds exactly one unscoped
 * read, and a join is never scoped.
 */
export function unscopedTeamReads(
  sites: readonly TeamReadSite[],
  allowlist: TeamReadAllowlist,
): string[] {
  const counts = unscopedReadsPerKey(sites);
  const allowlisted = (site: TeamReadSite) =>
    site.kind === "from" && readKey(site) in allowlist && counts.get(readKey(site)) === 1;
  return sites
    .filter((site) => !site.scoped && !allowlisted(site))
    .map((site) => `app/${site.file}:${site.line} unscoped team ${site.kind} in ${site.owner}`);
}

/** Allowlist entries that match no unscoped `.from(teams)` read. */
export function staleTeamReadAllowlist(
  sites: readonly TeamReadSite[],
  allowlist: TeamReadAllowlist,
): string[] {
  const unscoped = new Set(sites.filter((site) => !site.scoped).map(readKey));
  return Object.keys(allowlist).filter((key) => !unscoped.has(key));
}
