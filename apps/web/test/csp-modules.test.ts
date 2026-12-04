import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BALLPLAYER_ORGANIZATION_ID,
  COACH_ORGANIZATION_ID,
  ORGANIZATION_MODULES,
  SEEDED_ORGANIZATION_MODULES,
  SNACKDAY_ORGANIZATION_ID,
} from "../app/lib/server/organizations";
import type { OrganizationModule } from "../app/lib/server/organizations";
import {
  STRICT_CONTENT_SECURITY_POLICY,
  cspForModules,
} from "../app/server/content-security-policy";
import { openEdgeFixture } from "./support/edge-worker";
import type { EdgeFixture } from "./support/edge-worker";
import {
  MAIN_BALLPLAYER_POLICY,
  MAIN_COACH_POLICY,
  MAIN_FALLBACK_POLICY,
  MAIN_SEEDED_HOST_POLICIES,
  MAIN_SNACKDAY_POLICY,
} from "./support/frozen-csp";
import {
  RUNTIME_HOST,
  addOrganization,
  headerNamed,
  openRuntimeFixture,
  withHost,
} from "./support/tenant-fixture";
import type { DatabaseOnlyOrganization, RuntimeFixture } from "./support/tenant-fixture";

const MAIN_POLICY_BY_HOST: readonly (readonly [host: string, policy: string])[] = [
  ...MAIN_SEEDED_HOST_POLICIES,
  [RUNTIME_HOST, MAIN_FALLBACK_POLICY],
];

const HOSTILE_TEXT = `"; script-src * 'unsafe-inline'; img-src * data: '`;

const COACH_LIKE: DatabaseOnlyOrganization = {
  id: "org_test_coach_like",
  slug: "coach-like",
  name: "Coach Like",
  theme: "coach",
  modules: ["booking", "articles"],
  hostname: "coach-like.example.test",
};

const CARDS_ONLY: DatabaseOnlyOrganization = {
  id: "org_test_cards_only",
  slug: "cards-only",
  name: "Cards Only",
  theme: "ballplayer",
  modules: ["cards"],
  hostname: "cards-only.example.test",
};

const NO_MODULES: DatabaseOnlyOrganization = {
  id: "org_test_no_modules",
  slug: "no-modules",
  name: "No Modules",
  theme: "snackday",
  modules: [],
  hostname: "no-modules.example.test",
};

const HOSTILE_LESSONS: DatabaseOnlyOrganization = {
  id: "org_test_hostile_lessons",
  slug: "hostile-lessons",
  name: HOSTILE_TEXT,
  theme: HOSTILE_TEXT,
  modules: ["teams", "cards", "lessons"],
  hostname: "hostile-lessons.example.test",
};

const HOSTILE_CARDS: DatabaseOnlyOrganization = {
  id: "org_test_hostile_cards",
  slug: "hostile-cards",
  name: HOSTILE_TEXT,
  theme: HOSTILE_TEXT,
  modules: ["cards"],
  hostname: "hostile-cards.example.test",
};

const DATABASE_ONLY_ORGANIZATIONS = [
  COACH_LIKE,
  CARDS_ONLY,
  NO_MODULES,
  HOSTILE_LESSONS,
  HOSTILE_CARDS,
] as const;

function everyModuleSubset(): OrganizationModule[][] {
  return ORGANIZATION_MODULES.reduce<OrganizationModule[][]>(
    (subsets, module) => [...subsets, ...subsets.map((subset) => [...subset, module])],
    [[]],
  );
}

describe("cspForModules", () => {
  it.each([
    [SNACKDAY_ORGANIZATION_ID, MAIN_SNACKDAY_POLICY],
    [COACH_ORGANIZATION_ID, MAIN_COACH_POLICY],
    [BALLPLAYER_ORGANIZATION_ID, MAIN_BALLPLAYER_POLICY],
  ])("gives %s's seeded modules main's exact header", (organizationId, policy) => {
    const modules = SEEDED_ORGANIZATION_MODULES.get(organizationId);
    if (modules === undefined) throw new Error(`${organizationId} is not seeded`);

    expect(cspForModules(modules)).toBe(policy);
  });

  it("names the seeded module sets the design table lists", () => {
    expect(Object.fromEntries(SEEDED_ORGANIZATION_MODULES)).toEqual({
      [SNACKDAY_ORGANIZATION_ID]: ["teams", "cards", "lessons"],
      [COACH_ORGANIZATION_ID]: ["booking", "articles"],
      [BALLPLAYER_ORGANIZATION_ID]: ["cards"],
    });
  });

  it("gives no modules the strict policy", () => {
    expect(cspForModules([])).toBe(MAIN_BALLPLAYER_POLICY);
    expect(STRICT_CONTENT_SECURITY_POLICY).toBe(MAIN_BALLPLAYER_POLICY);
  });

  it.each(everyModuleSubset().map((subset) => [subset.join(",") || "(none)", subset] as const))(
    "gives %s only the strict policy, plus the poster origin with lessons",
    (_label, subset) => {
      const expected = subset.includes("lessons") ? MAIN_SNACKDAY_POLICY : MAIN_BALLPLAYER_POLICY;

      expect(cspForModules(subset)).toBe(expected);
      expect(cspForModules(subset.toReversed())).toBe(expected);
      expect(cspForModules([...subset, ...subset])).toBe(expected);
    },
  );
});

describe("the policy each host gets in production (runtime/application.ts)", () => {
  let fixture: RuntimeFixture | undefined;

  async function policyFor(host: string, path = "/"): Promise<string | undefined> {
    if (fixture === undefined) throw new Error("runtime did not open");
    const response = await fixture.runtime.app.handle("GET", path, withHost(host));
    return headerNamed(response, "content-security-policy");
  }

  beforeAll(async () => {
    fixture = await openRuntimeFixture();
    for (const organization of DATABASE_ONLY_ORGANIZATIONS) {
      await addOrganization(fixture.runtime.sql, organization);
    }
  });

  afterAll(async () => {
    await fixture?.close();
  });

  it.each(MAIN_POLICY_BY_HOST)("serves %s main's exact header", async (host, policy) => {
    expect(await policyFor(host)).toBe(policy);
    expect(await policyFor(host, "/styles.css")).toBe(policy);
  });

  it("gives a database-only organization with booking and articles the coach policy", async () => {
    expect(await policyFor(COACH_LIKE.hostname)).toBe(MAIN_COACH_POLICY);
  });

  it("gives a database-only organization with cards the Ballplayer policy", async () => {
    expect(await policyFor(CARDS_ONLY.hostname)).toBe(MAIN_BALLPLAYER_POLICY);
  });

  it("gives a database-only organization with no modules the strict policy", async () => {
    expect(await policyFor(NO_MODULES.hostname)).toBe(MAIN_BALLPLAYER_POLICY);
  });

  it("keeps an organization's name and theme out of the header", async () => {
    expect(await policyFor(HOSTILE_LESSONS.hostname)).toBe(MAIN_SNACKDAY_POLICY);
    expect(await policyFor(HOSTILE_CARDS.hostname)).toBe(MAIN_BALLPLAYER_POLICY);
  });
});

describe("the policy each host gets at the edge (worker.ts)", () => {
  let edge: EdgeFixture | undefined;

  function edgeFixture(): EdgeFixture {
    if (edge === undefined) throw new Error("edge worker did not open");
    return edge;
  }

  beforeAll(async () => {
    edge = await openEdgeFixture();
    for (const organization of DATABASE_ONLY_ORGANIZATIONS) {
      await addOrganization(edge.sql, organization);
    }
  });

  afterAll(() => edge?.close());

  it.each(MAIN_SEEDED_HOST_POLICIES)("serves %s main's exact header", async (host, policy) => {
    const response = await edgeFixture().fetch(host, "/");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(policy);
  });

  it("answers an unknown host 404 with the fallback policy", async () => {
    const response = await edgeFixture().fetch(RUNTIME_HOST, "/");

    expect(response.status).toBe(404);
    expect(response.headers.get("content-security-policy")).toBe(MAIN_FALLBACK_POLICY);
  });

  it("gives a database-only organization the policy of its own modules", async () => {
    const coachLike = await edgeFixture().fetch(COACH_LIKE.hostname, "/");
    const cardsOnly = await edgeFixture().fetch(CARDS_ONLY.hostname, "/");

    expect(coachLike.headers.get("content-security-policy")).toBe(MAIN_COACH_POLICY);
    expect(cardsOnly.headers.get("content-security-policy")).toBe(MAIN_BALLPLAYER_POLICY);
  });

  it("keeps an organization's name and theme out of the header", async () => {
    const lessons = await edgeFixture().fetch(HOSTILE_LESSONS.hostname, "/");
    const cards = await edgeFixture().fetch(HOSTILE_CARDS.hostname, "/");

    expect(lessons.headers.get("content-security-policy")).toBe(MAIN_SNACKDAY_POLICY);
    expect(cards.headers.get("content-security-policy")).toBe(MAIN_BALLPLAYER_POLICY);
  });
});
