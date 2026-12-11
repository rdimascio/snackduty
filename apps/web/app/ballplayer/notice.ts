import type { PageDef } from "@lesto/web";

import { SNACKDAY_PRIMARY_HOST } from "../lib/server/organizations";

export const SNACKDAY_SIGN_IN_PATH = "/sign-in";

/** The Snackday dev host: every dev host shares one server, so a dev link keeps the request's port. */
export const SNACKDAY_DEV_HOST = "localhost";

/** Where a surface with no configured public base URL sends a Ballplayer visitor. */
export const SNACKDAY_PRIMARY_ORIGIN = new URL(`https://${SNACKDAY_PRIMARY_HOST}`);

export interface BallplayerNoticeData {
  readonly signInHref: string;
}

export type BallplayerNoticePage = PageDef<"/", BallplayerNoticeData>;

/** The absolute Snackday sign-in URL for a request's `Host` header. */
export type SnackdaySignInLink = (host: string | undefined) => string;

export type BallplayerNoticeFactory = (signIn: SnackdaySignInLink) => BallplayerNoticePage;

export interface BallplayerNoticeModule {
  readonly ballplayerNoticePage: BallplayerNoticeFactory;
}

/** A deployed surface ignores the request host and links to its configured Snackday origin. */
export function publicSnackdaySignIn(publicBaseUrl: URL): SnackdaySignInLink {
  const href = new URL(SNACKDAY_SIGN_IN_PATH, publicBaseUrl).href;
  return () => href;
}

const DEV_PORT = /:(\d{1,5})$/u;

const MAX_PORT = 65_535;

function devPort(host: string | undefined): string | undefined {
  const digits = DEV_PORT.exec((host ?? "").trim())?.[1];
  return digits !== undefined && Number(digits) <= MAX_PORT ? digits : undefined;
}

/**
 * Dev serves `ballplayer.localhost:<port>` and `localhost:<port>` from one
 * server, so the link takes only the digits of the request's port and never
 * its host name.
 */
export function devSnackdaySignIn(host: string | undefined): string {
  const port = devPort(host);
  const origin = port === undefined ? SNACKDAY_DEV_HOST : `${SNACKDAY_DEV_HOST}:${port}`;
  return new URL(SNACKDAY_SIGN_IN_PATH, `http://${origin}`).href;
}
