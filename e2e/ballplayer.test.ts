import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  BALLPLAYER_NOTICE_LINK_TEXT,
  BALLPLAYER_NOTICE_TITLE,
} from "../apps/web/app/ballplayer/notice-page";
import { BALLPLAYER_CONTENT_SECURITY_POLICY } from "../apps/web/app/server/content-security-policy";
import { CHILDREN, FALCONS, cardPath, main } from "./support/pages";
import { useScenario } from "./support/scenario";
import { asRole, refused } from "./support/session";
import type { Role, RoleSession } from "./support/session";

setDefaultTimeout(90_000);

const NOT_FOUND_BODY = "Not Found";

const RETIRED_PAGES = ["/app", "/app/roster", "/app/lessons", "/dev/sign-in", "/sign-in"] as const;

const RETIRED_READS = [
  "/api/session",
  "/api/teams",
  `/api/teams/${FALCONS.teamId}/participants/${CHILDREN.avery.participantId}/skill-card`,
] as const;

const RETIRED_WRITES = [
  "/api/dev/sign-in",
  "/api/session/logout",
  `/api/teams/${FALCONS.teamId}/lessons/current/answers`,
] as const;

function pathIs(url: string, path: string): boolean {
  return new URL(url).pathname === path;
}

async function expectCollectibleCard(session: RoleSession, name: string): Promise<void> {
  await session.open(cardPath(CHILDREN.avery.participantId));
  const surface = main(session.page).locator('section[aria-label="Player card"]');
  const collectible = surface.locator(`article[aria-label="Player card for ${name}"]`);
  await collectible.waitFor();
  expect(await collectible.getAttribute("class")).toMatch(/^player-card tier-[a-z]+ /u);
}

describe("ballplayer host: the notice", () => {
  const scenario = useScenario();

  test("serves one static notice with no script and no redirect, and its one link opens Snackday sign-in", async () => {
    await asRole(
      scenario(),
      "signed-out",
      async (session) => {
        const response = await session.open("/");
        expect(response.headers()["content-security-policy"]).toBe(
          BALLPLAYER_CONTENT_SECURITY_POLICY,
        );
        expect(response.request().redirectedFrom()).toBeNull();
        const html = await response.text();
        expect(html).not.toMatch(/<script\b/iu);
        expect(html).not.toMatch(/http-equiv="?refresh/iu);
        expect(await session.page.locator("script, form, button, input").count()).toBe(0);
        await session.page
          .getByRole("heading", { level: 1, name: BALLPLAYER_NOTICE_TITLE, exact: true })
          .waitFor();

        const links = session.page.getByRole("link");
        expect(await links.count()).toBe(1);
        const link = session.page.getByRole("link", {
          name: BALLPLAYER_NOTICE_LINK_TEXT,
          exact: true,
        });
        const signIn = `http://localhost:${scenario().port}/sign-in`;
        expect(await link.getAttribute("href")).toBe(signIn);

        const opened = session.page.waitForResponse(
          (reply) => reply.request().isNavigationRequest() && pathIs(reply.url(), "/sign-in"),
        );
        await link.click();
        expect((await opened).status()).toBe(200);
        await session.page.waitForURL(signIn);
        await session.page.getByRole("form", { name: "Sign in with email" }).waitFor();
      },
      "ballplayer",
    );
  });

  test("answers the old app pages, the dev sign-in page and the API with the plain 404", async () => {
    await asRole(
      scenario(),
      "signed-out",
      async (session) => {
        for (const path of RETIRED_PAGES) {
          const response = await session.open(path, 404);
          expect(`${path}: ${await response.text()}`).toBe(`${path}: ${NOT_FOUND_BODY}`);
          expect(response.headers()["content-security-policy"]).toBe(
            BALLPLAYER_CONTENT_SECURITY_POLICY,
          );
        }
        await session.open("/");
        for (const path of RETIRED_READS) {
          const reply = await refused(session, "GET", path, undefined, [404]);
          expect(`${path}: ${reply.text}`).toBe(`${path}: ${NOT_FOUND_BODY}`);
        }
        for (const path of RETIRED_WRITES) {
          const reply = await refused(session, "POST", path, {}, [404]);
          expect(`${path}: ${reply.text}`).toBe(`${path}: ${NOT_FOUND_BODY}`);
        }
        const cookies = await session.context.cookies();
        expect(cookies).toEqual([]);
      },
      "ballplayer",
    );
  });
});

const CARD_VIEWERS: readonly Role[] = ["parent", "head-coach"];

describe("snackday: the collectible card on the player page", () => {
  const scenario = useScenario();

  for (const role of CARD_VIEWERS) {
    test(`${role}: Avery's player page renders the collectible card`, async () => {
      await asRole(scenario(), role, async (session) => {
        await expectCollectibleCard(session, CHILDREN.avery.displayName);
      });
    });
  }
});
