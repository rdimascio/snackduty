import { ballplayerApp } from "../app/ballplayer/app-page";
import { ballplayerHome } from "../app/ballplayer/home-page";
import { coachArticlePages } from "../app/coach/article-pages";
import { coachBookingPages } from "../app/coach/book-page";
import { coachHome } from "../app/coach/home-page";
import { FONT_NOT_FOUND } from "../app/server/fonts";
import type { SurfacePageSources } from "../runtime/surface-pages";
import { coachArticleFiles } from "./articles.gen";
import { routeFiles, routeModules } from "./routes.gen";

/**
 * The Worker's pages, imported statically so the bundle holds every one. Fonts
 * come from the `ASSETS` binding before the app runs, so a font the binding
 * does not have is a 404 here.
 */
export const edgePageSources: SurfacePageSources = {
  routeFiles,
  routeModules,
  ballplayerHome,
  ballplayerApp,
  coachHome,
  coachBookingPages,
  coachArticlePages,
  coachArticleFiles,
  fonts: () => FONT_NOT_FOUND,
};
