import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import type { AnyLestoResponse, HandleOptions } from "@lesto/web";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { devSnackdaySignIn, publicSnackdaySignIn } from "../app/ballplayer/notice";
import {
  BALLPLAYER_NOTICE_LINK_TEXT,
  BALLPLAYER_NOTICE_TEXT,
  BALLPLAYER_NOTICE_TITLE,
} from "../app/ballplayer/notice-page";
import {
  BALLPLAYER_CONTENT_SECURITY_POLICY,
  SNACKDAY_CONTENT_SECURITY_POLICY,
} from "../app/server/content-security-policy";
import { openRuntimeApplication } from "../runtime";
import type { RuntimeApplication } from "../runtime";
import { registerRuntimePages, withBrandPolicy, withRuntimeAssets } from "../runtime/web-surface";
import { findThirdPartyRisks, hasInlineScript, hasInlineStyle } from "./support/third-party";

const EXPECTED_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const SNACKDAY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const REQUIRED_DIRECTIVES = [
  "default-src",
  "script-src",
  "style-src",
  "img-src",
  "font-src",
  "connect-src",
  "media-src",
  "frame-src",
  "object-src",
  "base-uri",
  "form-action",
  "frame-ancestors",
];

const ALLOWED_SOURCES: ReadonlySet<string> = new Set(["'self'", "'none'"]);

const FONT_FILE = "inter-latin-wght-normal.woff2";

const fontBytes = new Uint8Array(
  readFileSync(new URL(`../public/fonts/${FONT_FILE}`, import.meta.url)),
);

const BALLPLAYER_HOSTS = ["ballplayer.co", "www.ballplayer.co", "ballplayer.localhost:3000"];

const SNACKDAY_PAGES: readonly [string, number][] = [
  ["/features", 200],
  ["/app", 200],
  ["/invite/x", 404],
];

const PRODUCTION_SIGN_IN = "https://staging.snackduty.test/sign-in";

const RETIRED_READS = [
  "/app",
  "/app/roster",
  "/app/lessons",
  "/sign-in",
  "/features",
  "/invite/x",
  "/dev/sign-in",
  "/api/teams",
  "/api/session",
  "/api/teams/team/participants/participant/skill-card",
  "/__lesto/client-errors",
  "/__lesto/data/x",
  "/__ballplayer/app",
  "/missing",
];

const RETIRED_WRITES = [
  "/",
  "/app",
  "/api/session/logout",
  "/api/teams",
  "/api/teams/team/lessons/current/answers",
  "/__lesto/browser-spans",
];

const DEV_RETIRED_WRITES = [...RETIRED_WRITES, "/api/dev/sign-in"];

const sameOrigin = { "sec-fetch-site": "same-origin" };

const SNACKDAY_HOSTS = [
  "staging.snackduty.test",
  "localhost:3000",
  "ballplayer.co.evil.test",
  undefined,
];

function directivesOf(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const directive of policy.split(";")) {
    const [name, ...sources] = directive.trim().split(/\s+/u);
    if (name !== undefined && name !== "") {
      expect(directives.has(name.toLowerCase())).toBe(false);
      directives.set(name.toLowerCase(), sources);
    }
  }
  return directives;
}

function expectStrictPolicy(policy: unknown): void {
  expect(policy).toBe(EXPECTED_POLICY);
  const directives = directivesOf(typeof policy === "string" ? policy : "");
  expect([...directives.keys()].toSorted()).toEqual(REQUIRED_DIRECTIVES.toSorted());
  for (const [name, sources] of directives) {
    expect({ name, sources: sources.length > 0 }).toEqual({ name, sources: true });
    for (const source of sources) {
      expect({ name, source, allowed: ALLOWED_SOURCES.has(source.toLowerCase()) }).toEqual({
        name,
        source,
        allowed: true,
      });
    }
  }
}

function headerNamed(response: AnyLestoResponse, name: string): string | string[] | undefined {
  const entry = Object.entries(response.headers).find(([header]) => header.toLowerCase() === name);
  return entry?.[1];
}

function policyOf(response: AnyLestoResponse): string | string[] | undefined {
  return headerNamed(response, "content-security-policy");
}

async function textOf(response: AnyLestoResponse): Promise<string> {
  const { body } = response;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return await new Response(body).text();
}

function withHost(host: string | undefined): HandleOptions {
  return host === undefined ? { headers: {} } : { headers: { host } };
}

async function get(app: App, path: string, host: string | undefined): Promise<AnyLestoResponse> {
  return await app.handle("GET", path, withHost(host));
}

function linksOf(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([^<]*)<\/a>/gu)].map(
    ([, href, text]) => `${text ?? ""} -> ${href ?? ""}`,
  );
}

async function expectBallplayerNotice(response: AnyLestoResponse, signIn: string): Promise<string> {
  const html = await textOf(response);
  expect(response.status).toBe(200);
  expectStrictPolicy(policyOf(response));
  expect(html).toContain(`<title>${BALLPLAYER_NOTICE_TITLE}</title>`);
  expect(html).toContain(`>${BALLPLAYER_NOTICE_TITLE}</h1>`);
  expect(html).toContain(BALLPLAYER_NOTICE_TEXT.replace("team's", "team&#x27;s"));
  expect(html).toContain('data-brand="ballplayer"');
  expect(html).toContain('href="/styles.css"');
  expect(linksOf(html)).toEqual([`${BALLPLAYER_NOTICE_LINK_TEXT} -> ${signIn}`]);
  expect(html).not.toMatch(/<(script|form|button|input|iframe)\b/iu);
  expect(html).not.toMatch(/http-equiv="?refresh/iu);
  expect(html).not.toContain("player-card");
  expect(html).not.toContain("/client.js");
  expect(hasInlineStyle(html)).toBe(false);
  expect(hasInlineScript(html)).toBe(false);
  expect(findThirdPartyRisks(html, "markup")).toEqual([signIn]);
  return html;
}

async function expectRetired(app: App, method: string, path: string, host: string) {
  const response = await app.handle(method, path, { headers: { ...sameOrigin, host } });
  expect({ method, path, status: response.status, body: await textOf(response) }).toEqual({
    method,
    path,
    status: 404,
    body: "Not Found",
  });
  expectStrictPolicy(policyOf(response));
}

async function expectSnackdayPage(response: AnyLestoResponse, status: number): Promise<void> {
  const html = await textOf(response);
  expect(response.status).toBe(status);
  expect(policyOf(response)).toBe(SNACKDAY_POLICY);
  expect(html).not.toContain('data-brand="ballplayer"');
}

async function expectSnackdayHome(response: AnyLestoResponse): Promise<void> {
  const html = await textOf(response);
  expect(response.status).toBe(200);
  expect(policyOf(response)).toBe(SNACKDAY_POLICY);
  expect(html).toContain("Snackday — youth sports, minus the chaos");
  expect(html).toContain("Don&#x27;t forget");
  expect(html).not.toContain('data-brand="ballplayer"');
  expect(html).not.toContain(BALLPLAYER_NOTICE_TITLE);
}

describe("the Ballplayer policy", () => {
  it("is the exact strict policy", () => {
    expect(BALLPLAYER_CONTENT_SECURITY_POLICY).toBe(EXPECTED_POLICY);
    expectStrictPolicy(BALLPLAYER_CONTENT_SECURITY_POLICY);
    expect(SNACKDAY_CONTENT_SECURITY_POLICY).toBe(SNACKDAY_POLICY);
  });

  it("rejects a policy that loosens any directive", () => {
    const loosened = [
      EXPECTED_POLICY.replace("img-src 'self'", "img-src 'self' https://cdn.example"),
      EXPECTED_POLICY.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"),
      EXPECTED_POLICY.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'"),
      EXPECTED_POLICY.replace("img-src 'self'", "img-src 'self' data:"),
      EXPECTED_POLICY.replace("connect-src 'self'", "connect-src *"),
      EXPECTED_POLICY.replace("; frame-ancestors 'none'", ""),
    ];
    for (const policy of loosened) {
      expect(() => expectStrictPolicy(policy)).toThrow();
    }
  });
});

describe("the Snackday sign-in link on the Ballplayer notice", () => {
  it("links a deployed surface to its configured Snackday origin whatever the request host", () => {
    const link = publicSnackdaySignIn(new URL("https://snackday.app"));

    for (const host of ["ballplayer.co", "www.ballplayer.co:8443", "evil.test", undefined]) {
      expect(link(host)).toBe("https://snackday.app/sign-in");
    }
  });

  it("links dev to the Snackday dev host on the request's port and never the request's name", () => {
    expect(devSnackdaySignIn("ballplayer.localhost:4123")).toBe("http://localhost:4123/sign-in");
    expect(devSnackdaySignIn("BALLPLAYER.localhost:3000 ")).toBe("http://localhost:3000/sign-in");
    expect(devSnackdaySignIn("ballplayer.localhost")).toBe("http://localhost/sign-in");
    expect(devSnackdaySignIn(undefined)).toBe("http://localhost/sign-in");
    expect(devSnackdaySignIn("evil.test:8080")).toBe("http://localhost:8080/sign-in");
    expect(devSnackdaySignIn("user@evil.test:8080")).toBe("http://localhost:8080/sign-in");
    expect(devSnackdaySignIn("ballplayer.localhost:99999")).toBe("http://localhost/sign-in");
    expect(devSnackdaySignIn("ballplayer.localhost:80/evil")).toBe("http://localhost/sign-in");
  });
});

describe("brands in production (runtime/web-surface.ts)", () => {
  let scratch = "";
  let runtime: RuntimeApplication | undefined;

  function app(): App {
    if (runtime === undefined) throw new Error("runtime did not open");
    return runtime.app;
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "snackday-ballplayer-brand-"));
    runtime = await openRuntimeApplication({
      mode: "staging",
      databasePath: join(scratch, "runtime.db"),
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: new URL("https://staging.snackduty.test"),
      appleClientId: "com.snackday.runtime-fixture",
      upstreamCredentialPathLoggingSafe: false,
    });
  });

  afterAll(async () => {
    await runtime?.close();
    await rm(scratch, { recursive: true, force: true });
  });

  it.each(BALLPLAYER_HOSTS)(
    "renders the notice with a link to the configured Snackday sign-in on %s",
    async (host) => {
      const response = await get(app(), "/", host);
      await expectBallplayerNotice(response, PRODUCTION_SIGN_IN);
      expect(headerNamed(response, "location")).toBeUndefined();
      expect(headerNamed(response, "refresh")).toBeUndefined();
    },
  );

  it.each(SNACKDAY_HOSTS)(
    "renders the Snackday page with the Snackday policy on %j",
    async (host) => {
      await expectSnackdayHome(await get(app(), "/", host));
    },
  );

  it("answers HEAD / on the Ballplayer host with the policy", async () => {
    const response = await app().handle("HEAD", "/", withHost("ballplayer.co"));

    expect(response.status).toBe(200);
    expectStrictPolicy(policyOf(response));
  });

  it("serves a self-hosted font on the Ballplayer host with the policy", async () => {
    const response = await get(app(), `/fonts/${FONT_FILE}`, "ballplayer.co");

    expect(response.status).toBe(200);
    expect(headerNamed(response, "content-type")).toBe("font/woff2");
    expect(response.body).toEqual(fontBytes);
    expectStrictPolicy(policyOf(response));
  });

  it("refuses files that are not bundled fonts", async () => {
    for (const path of ["/fonts/LICENSE-inter.txt", "/fonts/..%2Fpackage.json", "/fonts/"]) {
      const response = await get(app(), path, "ballplayer.co");
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
      expectStrictPolicy(policyOf(response));
    }
  });

  it.each(RETIRED_READS)(
    "answers GET %s on the Ballplayer host with the plain 404",
    async (path) => {
      await expectRetired(app(), "GET", path, "ballplayer.co");
    },
  );

  it.each(RETIRED_WRITES)(
    "answers POST %s on the Ballplayer host with the plain 404",
    async (path) => {
      await expectRetired(app(), "POST", path, "www.ballplayer.co");
    },
  );

  it.each(SNACKDAY_PAGES)(
    "renders %s on a Snackday host with the Snackday policy",
    async (path, status) => {
      await expectSnackdayPage(await get(app(), path, "staging.snackduty.test"), status);
    },
  );

  it("puts each brand policy on runtime wrapper responses", async () => {
    const requests: readonly [string, string, number][] = [
      ["GET", "/__snackday/release", 404],
      ["GET", "/api/dev/session", 404],
      ["GET", "/calendar/feed/token", 404],
      ["POST", "/api/teams/team/invitations", 503],
    ];
    for (const [method, path, status] of requests) {
      const ballplayer = await app().handle(method, path, withHost("ballplayer.co"));
      const snackday = await app().handle(method, path, withHost("staging.snackduty.test"));

      expect({ path, status: ballplayer.status }).toEqual({ path, status });
      expect({ path, policy: policyOf(ballplayer) }).toEqual({ path, policy: EXPECTED_POLICY });
      expect({ path, status: snackday.status }).toEqual({ path, status });
      expect({ path, policy: policyOf(snackday) }).toEqual({ path, policy: SNACKDAY_POLICY });
    }
  });

  it("gives Snackday responses the Snackday policy and no Ballplayer fonts", async () => {
    const font = await get(app(), `/fonts/${FONT_FILE}`, "staging.snackduty.test");
    const api = await get(app(), "/api/teams", "staging.snackduty.test");

    expect(font.status).toBe(404);
    expect(policyOf(font)).toBe(SNACKDAY_POLICY);
    expect(api.status).toBe(401);
    expect(policyOf(api)).toBe(SNACKDAY_POLICY);
  });
});

describe("brands on runtime static assets", () => {
  let out = "";

  beforeAll(async () => {
    out = await mkdtemp(join(tmpdir(), "snackday-ballplayer-assets-"));
    await writeFile(join(out, "styles.css"), "body{color:red}");
  });

  afterAll(async () => {
    await rm(out, { recursive: true, force: true });
  });

  const fallthrough: App = {
    migrationsApplied: [],
    handle: () => Promise.resolve({ status: 404, headers: {}, body: "" }),
  };

  it("puts the policy on the stylesheet for the Ballplayer host at the outer boundary", async () => {
    const response = await get(
      withBrandPolicy(withRuntimeAssets(fallthrough, out)),
      "/styles.css",
      "ballplayer.co",
    );

    expect(response.status).toBe(200);
    expect(response.body).toBe("body{color:red}");
    expectStrictPolicy(policyOf(response));
  });

  it("adds no policy inside the asset wrapper", async () => {
    const response = await get(withRuntimeAssets(fallthrough, out), "/styles.css", "ballplayer.co");

    expect(response.status).toBe(200);
    expect(policyOf(response)).toBeUndefined();
  });

  it("puts the Snackday policy on the stylesheet for a Snackday host", async () => {
    const response = await get(
      withBrandPolicy(withRuntimeAssets(fallthrough, out)),
      "/styles.css",
      "snackday.app",
    );

    expect(response.status).toBe(200);
    expect(policyOf(response)).toBe(SNACKDAY_POLICY);
  });
});

describe("brands in dev (lesto.app.ts)", () => {
  let app: App | undefined;

  function devApp(): App {
    if (app === undefined) throw new Error("dev app did not open");
    return app;
  }

  beforeAll(async () => {
    process.env["LESTO_DB"] = ":memory:";
    const { default: applicationConfig } = await import("../lesto.app");
    const config = await applicationConfig();
    await registerRuntimePages(config.app);
    app = await createApp(config);
  });

  it("renders the notice with a link to Snackday sign-in on the same dev port", async () => {
    await expectBallplayerNotice(
      await get(devApp(), "/", "ballplayer.localhost:3000"),
      "http://localhost:3000/sign-in",
    );
  });

  it("serves Snackday sign-in where the dev notice links", async () => {
    const response = await get(devApp(), "/sign-in", "localhost:3000");

    expect(response.status).toBe(200);
    expect(policyOf(response)).toBe(SNACKDAY_POLICY);
  });

  it.each(SNACKDAY_HOSTS)(
    "renders the Snackday page with the Snackday policy on %j",
    async (host) => {
      await expectSnackdayHome(await get(devApp(), "/", host));
    },
  );

  it("serves a self-hosted font on the Ballplayer host with the policy", async () => {
    const response = await get(devApp(), `/fonts/${FONT_FILE}`, BALLPLAYER_HOSTS[2]);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(fontBytes);
    expectStrictPolicy(policyOf(response));
  });

  it.each(RETIRED_READS)(
    "answers GET %s on the Ballplayer host with the plain 404",
    async (path) => {
      await expectRetired(devApp(), "GET", path, "ballplayer.localhost:3000");
    },
  );

  it.each(DEV_RETIRED_WRITES)(
    "answers POST %s on the Ballplayer host with the plain 404",
    async (path) => {
      await expectRetired(devApp(), "POST", path, "ballplayer.localhost:3000");
    },
  );

  it("signs in no one through the dev sign-in API on the Ballplayer host", async () => {
    const response = await devApp().handle("POST", "/api/dev/sign-in", {
      headers: { ...sameOrigin, host: "ballplayer.localhost:3000" },
      body: { persona: "parent" },
    });

    expect(response.status).toBe(404);
    expect(headerNamed(response, "set-cookie")).toBeUndefined();
  });

  it.each(SNACKDAY_PAGES)(
    "renders %s on a Snackday host with the Snackday policy",
    async (path, status) => {
      await expectSnackdayPage(await get(devApp(), path, "localhost:3000"), status);
    },
  );

  it("keeps the Snackday API on a Snackday host", async () => {
    const snackday = await get(devApp(), "/api/teams", "localhost:3000");

    expect(snackday.status).toBe(401);
    expect(policyOf(snackday)).toBe(SNACKDAY_POLICY);
  });
});
