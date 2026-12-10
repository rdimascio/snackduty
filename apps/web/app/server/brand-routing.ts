import { createElement } from "react";

import { lesto } from "@lesto/web";
import type {
  AnyLestoResponse,
  Context,
  HandleOptions,
  Lesto,
  LestoResponse,
  PageDef,
} from "@lesto/web";

import { BALLPLAYER_APP_PAGE_PATH } from "../ballplayer/app-data";
import type { BallplayerAppModule, BallplayerAppPage } from "../ballplayer/app-data";
import { brandForOrganization, brandOfRequest, staticModulesOfRequest } from "../brand/brand";
import type { Brand } from "../brand/brand";
import { COACH_ARTICLE_PATH, COACH_ARTICLES_PATH } from "../coach/articles";
import type { CoachArticles } from "../coach/articles";
import { readBookingForm } from "../coach/booking-form";
import type { CoachBooking, CoachBookingServices } from "../coach/booking-pages";
import { COACH_BOOK_PATH, COACH_BOOK_RETRY_PATH, COACH_BOOK_SENT_PATH } from "../coach/content";
import {
  COACH_ROBOTS_PATH,
  COACH_SITEMAP_PATH,
  coachRobotsResponse,
  coachSitemapResponse,
} from "../coach/sitemap";
import { cspForModules, withContentSecurityPolicy } from "./content-security-policy";
import { FONT_ROUTE, fontResponse } from "./fonts";
import type { FontSource } from "./fonts";
import type { RequestHeaders, Tenant, TenantResolver } from "../tenant/tenant";

export type RequestHandle = (
  method: string,
  path: string,
  options?: HandleOptions,
) => Promise<LestoResponse>;

export interface BrandPages {
  readonly ballplayerHome: PageDef<"/">;
  readonly coachHome: PageDef<"/">;
  /** Without it the article, sitemap and robots paths are a 404 on the coach host. */
  readonly coachArticles?: CoachArticles;
  /** The Ballplayer `/app` page; without it the page module is imported on its first request. */
  readonly ballplayerApp?: BallplayerAppPage;
  /** Without it `/fonts/*` is read from `public/fonts` on disk. */
  readonly fonts?: FontSource;
}

const BALLPLAYER_PAGE_PATHS: ReadonlySet<string> = new Set(["/"]);

const COACH_PAGE_PATHS: ReadonlySet<string> = new Set(["/"]);

const COACH_BOOKING_PAGE_PATHS: ReadonlySet<string> = new Set([
  COACH_BOOK_PATH,
  COACH_BOOK_SENT_PATH,
]);

const COACH_BOOKING_FORM_PATHS: ReadonlySet<string> = new Set([COACH_BOOK_PATH]);

const COACH_ARTICLE_PAGE_PATHS: ReadonlySet<string> = new Set([
  COACH_ARTICLES_PATH,
  COACH_SITEMAP_PATH,
  COACH_ROBOTS_PATH,
]);

const FORM_METHOD = "POST";

const SEE_OTHER = 303;

const FONT_PATH_PREFIX = "/fonts/";

const BALLPLAYER_APP_PATH = "/app";

const BALLPLAYER_INTERNAL_PREFIX = "/__ballplayer/";

const PLATFORM_PATHS: ReadonlySet<string> = new Set(["/styles.css", "/client.js"]);

const PLATFORM_PREFIXES: readonly string[] = ["/api/", "/__lesto/"];

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

const notFound: LestoResponse = {
  status: 404,
  headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  body: "Not Found",
};

const CACHE_CONTROL_HEADER = "cache-control";

const PRIVATE_NO_STORE = "private, no-store";

function withPrivateNoStore<R extends AnyLestoResponse>(response: R): R {
  const headers: LestoResponse["headers"] = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (name.toLowerCase() !== CACHE_CONTROL_HEADER) headers[name] = value;
  }
  headers[CACHE_CONTROL_HEADER] = PRIVATE_NO_STORE;
  return { ...response, headers };
}

function isBallplayerRoute(method: string, path: string): boolean {
  return (
    READ_METHODS.has(method.toUpperCase()) &&
    (BALLPLAYER_PAGE_PATHS.has(path) || path.startsWith(FONT_PATH_PREFIX))
  );
}

function isCoachArticleRoute(path: string, articles: CoachArticles | undefined): boolean {
  if (articles === undefined) return false;
  return COACH_ARTICLE_PAGE_PATHS.has(path) || articles.library.findByPath(path) !== undefined;
}

function isCoachRoute(
  method: string,
  path: string,
  bookingOpen: boolean,
  articles: CoachArticles | undefined,
): boolean {
  const upper = method.toUpperCase();
  if (READ_METHODS.has(upper)) {
    return (
      COACH_PAGE_PATHS.has(path) ||
      path.startsWith(FONT_PATH_PREFIX) ||
      (bookingOpen && COACH_BOOKING_PAGE_PATHS.has(path)) ||
      isCoachArticleRoute(path, articles)
    );
  }
  return bookingOpen && upper === FORM_METHOD && COACH_BOOKING_FORM_PATHS.has(path);
}

function isBallplayerAppRoute(method: string, path: string): boolean {
  return READ_METHODS.has(method.toUpperCase()) && path === BALLPLAYER_APP_PATH;
}

function isBallplayerInternalPath(path: string): boolean {
  return path.startsWith(BALLPLAYER_INTERNAL_PREFIX);
}

function isPlatformPath(path: string): boolean {
  return PLATFORM_PATHS.has(path) || PLATFORM_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function brandSite(home: PageDef<"/">, fonts: FontSource): Lesto {
  return lesto()
    .styles("/styles.css")
    .page("/", home)
    .get(FONT_ROUTE, (c) => fonts(c.param("file")));
}

async function submitLessonRequest(
  c: Context,
  site: Lesto,
  booking: CoachBookingServices,
): Promise<AnyLestoResponse> {
  const submission = readBookingForm(c.req.body);
  if (submission.kind === "invalid") {
    return withPrivateNoStore(
      await site.handle("GET", COACH_BOOK_RETRY_PATH, {
        headers: c.req.headers,
        body: c.req.body,
      }),
    );
  }
  if (submission.kind === "valid") {
    await booking.requests.record(submission.request, {
      afterResponse: booking.currentAfterResponse?.(),
    });
  }
  return withPrivateNoStore(c.redirect(COACH_BOOK_SENT_PATH, SEE_OTHER));
}

function withCoachArticles(
  site: Lesto,
  articles: CoachArticles | undefined,
  bookingOpen: boolean,
): Lesto {
  if (articles === undefined) return site;
  return site
    .page(COACH_ARTICLES_PATH, articles.pages.list)
    .page(COACH_ARTICLE_PATH, articles.pages.article)
    .get(COACH_SITEMAP_PATH, () => coachSitemapResponse(articles.library, bookingOpen))
    .get(COACH_ROBOTS_PATH, () => coachRobotsResponse());
}

function coachSite(
  home: PageDef<"/">,
  fonts: FontSource,
  booking: CoachBooking | undefined,
  articles: CoachArticles | undefined,
): Lesto {
  const site = withCoachArticles(brandSite(home, fonts), articles, booking !== undefined);
  if (booking === undefined) return site;
  return site
    .page(COACH_BOOK_PATH, booking.pages.book)
    .page(COACH_BOOK_SENT_PATH, booking.pages.bookSent)
    .page(COACH_BOOK_RETRY_PATH, booking.pages.bookRetry)
    .post(COACH_BOOK_PATH, booking.postLimit, (c) => submitLessonRequest(c, site, booking));
}

const TENANT_RESOLVE_FAILED = JSON.stringify({ level: "error", event: "tenant.resolve_failed" });

/**
 * The brand router runs behind the kernel's rate limit and origin check, so it
 * is the one place that reads the tenant tables. A failed read falls back to
 * the static host map, which is what main served.
 */
async function routedBrand(
  headers: RequestHeaders | undefined,
  tenants: TenantResolver | undefined,
): Promise<Brand> {
  if (tenants === undefined) return brandOfRequest(headers);
  try {
    return brandForOrganization((await tenants.resolve(headers)).organizationId);
  } catch {
    console.error(TENANT_RESOLVE_FAILED);
    return brandOfRequest(headers);
  }
}

/**
 * The CSP wrapper sits outside the kernel, so it never reads: it takes the
 * modules of the tenant the router resolved for this host, or the static host
 * map's modules for a request the router never saw (a kernel 403 or 429, a
 * built asset).
 */
function securedModules(
  headers: RequestHeaders | undefined,
  tenants: TenantResolver | undefined,
): Tenant["modules"] {
  return tenants?.peek(headers)?.modules ?? staticModulesOfRequest(headers);
}

export function withBrandSecurity(handle: RequestHandle, tenants?: TenantResolver): RequestHandle {
  return async (method, path, options) => {
    const response = await handle(method, path, options);
    return withContentSecurityPolicy(
      response,
      cspForModules(securedModules(options?.headers, tenants)),
    );
  };
}

export function withBrandRoutes(
  handle: RequestHandle,
  pages: BrandPages,
  coachBooking?: CoachBooking,
  tenants?: TenantResolver,
): RequestHandle {
  const fonts = pages.fonts ?? fontResponse;
  const ballplayer = brandSite(pages.ballplayerHome, fonts);
  const coach = coachSite(pages.coachHome, fonts, coachBooking, pages.coachArticles);
  const bookingOpen = coachBooking !== undefined;
  return async (method, path, options) => {
    if (isBallplayerInternalPath(path)) return notFound;
    const brand = await routedBrand(options?.headers, tenants);
    if (brand === "snackday") return handle(method, path, options);
    if (brand === "coach") {
      if (isCoachRoute(method, path, bookingOpen, pages.coachArticles))
        return coach.handle(method.toUpperCase(), path, options);
      if (isPlatformPath(path)) return handle(method, path, options);
      return notFound;
    }
    if (isBallplayerRoute(method, path)) {
      return ballplayer.handle(method.toUpperCase(), path, options);
    }
    if (isBallplayerAppRoute(method, path)) {
      return withPrivateNoStore(await handle(method, BALLPLAYER_APP_PAGE_PATH, options));
    }
    if (isPlatformPath(path)) return handle(method, path, options);
    return notFound;
  };
}

let ballplayerAppModule: Promise<BallplayerAppModule> | undefined;

function loadBallplayerApp(): Promise<BallplayerAppModule> {
  ballplayerAppModule ??= import(
    new URL("../ballplayer/app-page.tsx", import.meta.url).href
  ) as Promise<BallplayerAppModule>;
  return ballplayerAppModule;
}

let loadedBallplayerApp: BallplayerAppPage | undefined;

function loadedPage(): BallplayerAppPage {
  if (loadedBallplayerApp === undefined) throw new Error("Ballplayer app page is not loaded.");
  return loadedBallplayerApp;
}

const ballplayerAppPage: BallplayerAppPage = {
  component: (data) => createElement(loadedPage().component, data),
  load: async (c, search) => {
    loadedBallplayerApp = (await loadBallplayerApp()).ballplayerApp;
    const load = loadedBallplayerApp.load;
    if (load === undefined) throw new Error("Ballplayer app page has no loader.");
    return load(c, search);
  },
  metadata: (data) => loadedPage().metadata?.(data) ?? {},
};

const routedApps = new WeakSet<Lesto>();

export function routeBrands(
  app: Lesto,
  pages: BrandPages,
  coachBooking?: CoachBooking,
  tenants?: TenantResolver,
): Lesto {
  if (routedApps.has(app)) return app;
  routedApps.add(app);
  app.page(BALLPLAYER_APP_PAGE_PATH, pages.ballplayerApp ?? ballplayerAppPage);
  app.handle = withBrandRoutes(app.handle.bind(app), pages, coachBooking, tenants);
  return app;
}

const securedApps = new WeakSet<Lesto>();

export function secureBrands(app: Lesto, tenants?: TenantResolver): Lesto {
  if (securedApps.has(app)) return app;
  securedApps.add(app);
  app.handle = withBrandSecurity(app.handle.bind(app), tenants);
  return app;
}
