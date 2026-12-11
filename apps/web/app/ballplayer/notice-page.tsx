import type { ReactNode } from "react";

import type { BallplayerNoticeData, BallplayerNoticeFactory } from "./notice";

export const BALLPLAYER_NOTICE_TITLE = "Ballplayer is part of Snackday now";

export const BALLPLAYER_NOTICE_TEXT =
  "Player cards now live in Snackday, next to your team's schedule and roster. Sign in to Snackday to see them.";

export const BALLPLAYER_NOTICE_LINK_TEXT = "Sign in to Snackday";

function BallplayerNotice({ signInHref }: BallplayerNoticeData): ReactNode {
  return (
    <div className="hero-glow min-h-dvh bg-field text-chalk" data-app-shell data-brand="ballplayer">
      <main
        className="mx-auto flex min-h-dvh max-w-3xl flex-col justify-center px-6 py-20 lg:px-10"
        id="main-content"
      >
        <h1 className="font-display text-5xl leading-[0.95] font-extrabold tracking-tight uppercase sm:text-6xl">
          {BALLPLAYER_NOTICE_TITLE}
        </h1>
        <p className="mt-6 max-w-xl text-lg text-muted sm:text-xl">{BALLPLAYER_NOTICE_TEXT}</p>
        <p className="mt-10">
          <a
            className="inline-flex min-h-11 items-center justify-center rounded-lg bg-clay px-6 py-2 text-sm font-bold tracking-[0.2em] text-ink uppercase transition-colors hover:bg-clay/90"
            href={signInHref}
          >
            {BALLPLAYER_NOTICE_LINK_TEXT}
          </a>
        </p>
      </main>
    </div>
  );
}

export const ballplayerNoticePage: BallplayerNoticeFactory = (signIn) => ({
  component: BallplayerNotice,
  load: (c) => ({ signInHref: signIn(c.header("host")) }),
  metadata: () => ({
    title: BALLPLAYER_NOTICE_TITLE,
    description: BALLPLAYER_NOTICE_TEXT,
    links: [{ rel: "canonical", href: "/" }],
  }),
});
