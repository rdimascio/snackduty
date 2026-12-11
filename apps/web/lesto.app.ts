import { openSqlite } from "@lesto/runtime";
import { env } from "./env";
import { createApplication } from "./app/lib/server/composition";
import { identityServices } from "./app/lib/server/identity";
import { devInviteDeliverer } from "./app/lib/server/invite-delivery";
import { createAppleIdentityVerifier } from "./app/lib/server/apple-identity";
import { unavailableInviteDeliverer } from "./runtime/delivery";
import { runtimeConfiguration } from "./runtime/config";
import { aesGcmInvitationPayloadCipher } from "./app/lib/server/invitation-sends";
import { reelLessonCatalog } from "./app/lessons/catalog";
import { routeBrands, secureBrands } from "./app/server/brand-routing";
import { tenantResolver } from "./app/tenant/tenant";
import { ballplayerNoticePage } from "./app/ballplayer/notice-page";
import { devSnackdaySignIn, publicSnackdaySignIn } from "./app/ballplayer/notice";
import { coachHome } from "./app/coach/home-page";
import { coachBookingPages } from "./app/coach/book-page";
import { coachArticlePages } from "./app/coach/article-pages";
import { articleVisibilityFor, loadCoachArticles } from "./app/coach/articles";
import { registerDevSkillEventRoutes } from "./app/dev/skill-events";
import { registerDevSignIn } from "./app/dev/sign-in";

// Lesto invokes this factory per boot; importing it opens no database.
export default async function applicationConfig() {
  const mode = env.SNACKDAY_RUNTIME_MODE;
  if (mode !== "development" && mode !== "staging" && mode !== "production") {
    throw new Error("SNACKDAY_RUNTIME_MODE must be development, staging, or production.");
  }
  const snackdaySignIn =
    mode === "development"
      ? devSnackdaySignIn
      : publicSnackdaySignIn(runtimeConfiguration(process.env).publicBaseUrl);
  const { db: sql } = await openSqlite(env.LESTO_DB);
  const { db, sessions } = await identityServices(sql, {
    mode: mode === "development" ? "development" : "verified",
    clock: Date.now,
  });
  const audience = env.SNACKDAY_APPLE_CLIENT_ID?.trim();
  const { config, coachBooking } = createApplication({
    sql,
    db,
    sessions,
    clock: Date.now,
    mode,
    developmentSignIn: env.SNACKDAY_DEV_SIGN_IN,
    lessons: {
      enabled: env.SNACKDAY_LESSON_OF_THE_WEEK,
      catalog: reelLessonCatalog({ clock: Date.now }),
    },
    inviteDelivery: mode === "development" ? devInviteDeliverer() : unavailableInviteDeliverer(),
    ...(mode === "development"
      ? {
          // Public, synthetic-only development key. Remote delivery never uses it.
          invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(7)),
        }
      : {}),
    ...(audience ? { appleVerifier: createAppleIdentityVerifier({ audience }) } : {}),
  });
  const app = registerDevSignIn(
    registerDevSkillEventRoutes(config.app, {
      enabled: env.SNACKDAY_DEV_SIGN_IN,
      db,
      sessions,
      clock: Date.now,
    }),
    { enabled: env.SNACKDAY_DEV_SIGN_IN, db, sessions },
  );
  const articleLibrary = loadCoachArticles(articleVisibilityFor(mode));
  const tenants = tenantResolver(db);
  return {
    ...config,
    app: secureBrands(
      routeBrands(
        app,
        {
          ballplayerNotice: ballplayerNoticePage(snackdaySignIn),
          coachHome,
          coachArticles: { library: articleLibrary, pages: coachArticlePages(articleLibrary) },
        },
        { ...coachBooking, pages: coachBookingPages },
        tenants,
      ),
      tenants,
    ),
  };
}
