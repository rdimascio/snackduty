import type { LestoResponse } from "@lesto/web";

import { staticModulesForHost } from "../brand/brand";
import {
  BALLPLAYER_ORGANIZATION_ID,
  COACH_ORGANIZATION_ID,
  ORGANIZATION_MODULES,
  SEEDED_ORGANIZATION_MODULES,
  SNACKDAY_ORGANIZATION_ID,
} from "../lib/server/organizations";
import type { OrganizationModule } from "../lib/server/organizations";

type HeaderMap = LestoResponse["headers"];

type Directive = readonly [name: string, sources: readonly string[]];

type ExtraSources = Readonly<Record<string, readonly string[]>>;

export const REEL_MEDIA_ORIGIN = "https://media.dimasciobaseball.com";

const SELF = "'self'";

const NONE = "'none'";

const STRICT_DIRECTIVES: readonly Directive[] = [
  ["default-src", [SELF]],
  ["script-src", [SELF]],
  ["style-src", [SELF]],
  ["img-src", [SELF]],
  ["font-src", [SELF]],
  ["connect-src", [SELF]],
  ["media-src", [SELF]],
  ["frame-src", [NONE]],
  ["object-src", [NONE]],
  ["base-uri", [NONE]],
  ["form-action", [SELF]],
  ["frame-ancestors", [NONE]],
];

const NO_EXTRA_SOURCES: ExtraSources = {};

/**
 * The only sources a module adds beyond the strict policy. Lesson posters come
 * from the Reel media origin until they are proxied same-origin.
 */
const MODULE_EXTRA_SOURCES: Readonly<Record<OrganizationModule, ExtraSources>> = {
  teams: NO_EXTRA_SOURCES,
  cards: NO_EXTRA_SOURCES,
  lessons: { "img-src": [REEL_MEDIA_ORIGIN] },
  booking: NO_EXTRA_SOURCES,
  articles: NO_EXTRA_SOURCES,
};

function serializePolicy(directives: readonly Directive[]): string {
  return directives.map(([name, sources]) => [name, ...sources].join(" ")).join("; ");
}

function withExtraSources(
  directives: readonly Directive[],
  extras: readonly ExtraSources[],
): readonly Directive[] {
  return directives.map(([name, sources]) => [
    name,
    [...new Set([...sources, ...extras.flatMap((extra) => extra[name] ?? [])])],
  ]);
}

/** The policy for a tenant, from its module set only. */
export function cspForModules(modules: Iterable<OrganizationModule>): string {
  const enabled: ReadonlySet<OrganizationModule> = new Set(modules);
  const extras = ORGANIZATION_MODULES.filter((module) => enabled.has(module)).map(
    (module) => MODULE_EXTRA_SOURCES[module],
  );
  return serializePolicy(withExtraSources(STRICT_DIRECTIVES, extras));
}

function seededPolicy(organizationId: string): string {
  const modules = SEEDED_ORGANIZATION_MODULES.get(organizationId);
  if (modules === undefined) throw new Error(`No seeded organization ${organizationId}.`);
  return cspForModules(modules);
}

export const BALLPLAYER_CONTENT_SECURITY_POLICY = seededPolicy(BALLPLAYER_ORGANIZATION_ID);

export const COACH_CONTENT_SECURITY_POLICY = seededPolicy(COACH_ORGANIZATION_ID);

export const SNACKDAY_CONTENT_SECURITY_POLICY = seededPolicy(SNACKDAY_ORGANIZATION_ID);

export const STRICT_CONTENT_SECURITY_POLICY = cspForModules([]);

export const CONTENT_SECURITY_POLICY_HEADER = "content-security-policy";

export function withContentSecurityPolicy<R extends { readonly headers: HeaderMap }>(
  response: R,
  policy: string,
): R {
  const headers: HeaderMap = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (name.toLowerCase() !== CONTENT_SECURITY_POLICY_HEADER) headers[name] = value;
  }
  headers[CONTENT_SECURITY_POLICY_HEADER] = policy;
  return { ...response, headers };
}

export type FetchHandle<Context> = (request: Request, ctx?: Context) => Promise<Response>;

export function withBrandSecurityFetch<Context>(
  handle: FetchHandle<Context>,
): FetchHandle<Context> {
  return async (request, ctx) => {
    const response = await handle(request, ctx);
    const secured = new Response(response.body, response);
    secured.headers.set(
      CONTENT_SECURITY_POLICY_HEADER,
      cspForModules(staticModulesForHost(request.headers.get("host") ?? undefined)),
    );
    return secured;
  };
}
