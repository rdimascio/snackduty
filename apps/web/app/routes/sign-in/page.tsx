import type { ReactNode } from "react";

import type { Context, PageDef } from "@lesto/web";
import { CircleCheck } from "lucide-react";

import { BrandMark } from "../../components/brand";
import { ButtonLink } from "../../components/ui/button";
import { cardClass } from "../../components/ui/styles";
import EmailSignIn from "../../islands/email-sign-in";
import { appServices } from "../../lib/server/app-services";
import { authenticatedAdult } from "../../lib/server/identity";
import { cn } from "../../lib/utils";

type SignInData = { readonly signedIn: boolean };

/** The loader never sees the sign-in token: it travels in the URL fragment. */
const load = async (c: Context<"/sign-in">): Promise<SignInData> => {
  const services = appServices(c);
  if (services === undefined) return { signedIn: false };
  const identity = await authenticatedAdult(services.db, services.sessions, c.header("cookie"));
  return { signedIn: identity !== undefined };
};

function SignedIn(): ReactNode {
  return (
    <div className="text-center">
      <span className="mx-auto grid size-12 place-items-center rounded-full bg-success-soft text-success">
        <CircleCheck aria-hidden="true" className="size-6" strokeWidth={2} />
      </span>
      <h2 className="mt-4 text-[1.0625rem] font-semibold">You are signed in</h2>
      <p className="mt-1 text-[0.9375rem] leading-6 text-muted-foreground">
        This browser already has a Snackday session.
      </p>
      <ButtonLink className="mt-6 w-full" href="/app">
        Go to your teams
      </ButtonLink>
    </div>
  );
}

function SignInPage(data: SignInData): ReactNode {
  return (
    <main
      className="flex min-h-dvh flex-col items-center justify-center px-4 py-12 sm:py-16"
      id="main-content"
      tabIndex={-1}
    >
      <div className="w-full max-w-sm">
        <a aria-label="Snackday home" className="mx-auto block w-fit rounded-xl" href="/">
          <BrandMark className="size-12" />
        </a>
        <h1 className="mt-5 text-center font-display text-[1.75rem] font-bold leading-tight tracking-tight">
          Sign in to Snackday
        </h1>
        <p className="mt-1.5 text-center text-[0.9375rem] text-muted-foreground">
          We email you a link. No password needed.
        </p>
        <div className={cn(cardClass, "mt-7 p-5 sm:p-6")}>
          {data.signedIn ? (
            <SignedIn />
          ) : (
            <>
              <EmailSignIn />
              <noscript>
                <p className="mt-4 text-center text-sm text-muted-foreground">
                  Sign-in needs JavaScript. Turn it on and reload this page.
                </p>
              </noscript>
            </>
          )}
        </div>
        <p className="mt-6 text-center text-[0.8125rem] leading-5 text-muted-foreground">
          First time here? The same link sets up your account. Snackday is for adults only.
        </p>
      </div>
    </main>
  );
}

const page: PageDef<"/sign-in", SignInData> = {
  component: SignInPage,
  load,
  metadata: () => ({
    title: "Sign in — Snackday",
    description: "Sign in to Snackday with a link sent to your email.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
