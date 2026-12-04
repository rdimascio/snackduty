import type { DiscoveredFile } from "@lesto/router";
import { applyFileRoutes } from "@lesto/web";
import type { LoadedFileRoutes, Lesto, PageDef } from "@lesto/web";

import type { BallplayerAppPage } from "../app/ballplayer/app-data";
import { loadCoachArticles } from "../app/coach/articles";
import type {
  ArticleVisibility,
  CoachArticleFile,
  CoachArticleLibrary,
  CoachArticlePages,
} from "../app/coach/articles";
import type { CoachBookingPages, CoachBookingServices } from "../app/coach/booking-pages";
import { routeBrands } from "../app/server/brand-routing";
import type { FontSource } from "../app/server/fonts";
import type { TenantResolver } from "../app/tenant/tenant";

/** Remote deploys (the VM runtime and the Worker) never serve a draft article. */
export const REMOTE_ARTICLE_VISIBILITY: ArticleVisibility = "published-only";

/** Every page module a deployed surface registers, however it was loaded. */
export interface SurfacePageSources {
  readonly routeFiles: readonly DiscoveredFile[];
  readonly routeModules: LoadedFileRoutes;
  readonly ballplayerHome: PageDef<"/">;
  readonly ballplayerApp?: BallplayerAppPage;
  readonly coachHome: PageDef<"/">;
  readonly coachBookingPages: CoachBookingPages;
  readonly coachArticlePages: (library: CoachArticleLibrary) => CoachArticlePages;
  /** Without it the articles are read from `app/coach/articles` on disk. */
  readonly coachArticleFiles?: readonly CoachArticleFile[];
  readonly fonts?: FontSource;
}

/** The file routes plus the brand router, the same on the VM runtime and the Worker. */
export function registerSurfacePages(
  app: Lesto,
  sources: SurfacePageSources,
  coachBooking?: CoachBookingServices,
  tenants?: TenantResolver,
): Lesto {
  applyFileRoutes(app, sources.routeFiles, sources.routeModules);
  const articleLibrary =
    sources.coachArticleFiles === undefined
      ? loadCoachArticles(REMOTE_ARTICLE_VISIBILITY)
      : loadCoachArticles(REMOTE_ARTICLE_VISIBILITY, sources.coachArticleFiles);
  return routeBrands(
    app,
    {
      ballplayerHome: sources.ballplayerHome,
      coachHome: sources.coachHome,
      coachArticles: {
        library: articleLibrary,
        pages: sources.coachArticlePages(articleLibrary),
      },
      ...(sources.ballplayerApp === undefined ? {} : { ballplayerApp: sources.ballplayerApp }),
      ...(sources.fonts === undefined ? {} : { fonts: sources.fonts }),
    },
    coachBooking === undefined ? undefined : { ...coachBooking, pages: sources.coachBookingPages },
    tenants,
  );
}
