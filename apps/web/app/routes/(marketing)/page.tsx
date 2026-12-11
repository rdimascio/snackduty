import type { ReactNode } from "react";

import type { PageDef } from "@lesto/web";
import type { LucideIcon } from "lucide-react";
import { ArrowRight, CalendarDays, Check, Cookie, MapPin, ShieldCheck, Users } from "lucide-react";

import { BrandMark } from "../../components/brand";
import { Avatar } from "../../components/ui/avatar";
import { ButtonLink } from "../../components/ui/button";
import { DateTile } from "../../components/ui/date-tile";
import { cardClass, pillClass } from "../../components/ui/styles";
import { cn } from "../../lib/utils";

const SITE_WIDTH = "mx-auto max-w-6xl px-4 sm:px-6 lg:px-10";
const PREVIEW_GAME_DATE = "2026-04-18";
const PREVIEW_PRACTICE_DATE = "2026-04-21";
const START_HREF = "/app";

const RSVP_OPTIONS = ["Going", "Maybe", "No"] as const;
const SELECTED_RSVP: (typeof RSVP_OPTIONS)[number] = "Going";

function RsvpControl(): ReactNode {
  return (
    <div className="grid grid-cols-3 gap-1 rounded-xl bg-secondary p-1">
      {RSVP_OPTIONS.map((option) => (
        <span
          className={cn(
            "inline-flex min-h-8 items-center justify-center gap-1 rounded-lg text-[0.8125rem] font-semibold",
            option === SELECTED_RSVP ? "bg-card text-success shadow-card" : "text-muted-foreground",
          )}
          key={option}
        >
          {option === SELECTED_RSVP ? <Check className="size-3.5" strokeWidth={2.5} /> : null}
          {option}
        </span>
      ))}
    </div>
  );
}

function PhonePreview(): ReactNode {
  return (
    <div className="relative mx-auto w-full max-w-[19.5rem] lg:mr-6">
      <div className="rounded-[2.75rem] bg-foreground p-2.5 shadow-2xl shadow-foreground/25">
        <div className="overflow-hidden rounded-[2.25rem] bg-background">
          <div className="flex items-center justify-between px-5 pb-2 pt-4">
            <div className="flex items-center gap-2">
              <BrandMark className="size-6" />
              <span className="text-[0.8125rem] font-semibold">Falcons</span>
            </div>
            <Avatar name="Pat Parent" size="sm" />
          </div>
          <div className="space-y-3 px-3.5 pb-5 pt-2">
            <p className="px-1 font-display text-lg font-bold tracking-tight">Next up</p>
            <div className={cn(cardClass, "p-3.5")}>
              <div className="flex gap-3">
                <DateTile localDate={PREVIEW_GAME_DATE} tone="strong" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[0.8125rem] font-semibold tabular-nums">10:00 AM</span>
                    <span className={pillClass("game")}>Game</span>
                  </div>
                  <p className="mt-1 text-[1.0625rem] font-semibold leading-snug">Game vs. Hawks</p>
                  <p className="mt-0.5 flex items-center gap-1 text-[0.8125rem] text-muted-foreground">
                    <MapPin className="size-3.5" strokeWidth={1.9} />
                    Riverside Park, Field 1
                  </p>
                </div>
              </div>
              <div className="mt-3.5">
                <RsvpControl />
              </div>
              <p className="mt-2 flex items-center gap-1.5 text-[0.8125rem] tabular-nums text-muted-foreground">
                <Users className="size-3.5" strokeWidth={1.9} />
                12 going · 2 maybe
              </p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <span className={pillClass("sun")}>Snacks: You</span>
                <span className={pillClass("neutral")}>Scorebook: Cole</span>
              </div>
            </div>
            <div className={cn(cardClass, "flex items-center gap-3 p-3")}>
              <DateTile localDate={PREVIEW_PRACTICE_DATE} />
              <div className="min-w-0 flex-1">
                <p className="text-[0.8125rem] tabular-nums text-muted-foreground">5:30 PM</p>
                <p className="text-[0.9375rem] font-semibold">Practice</p>
              </div>
              <span className={pillClass("green")}>Going</span>
            </div>
          </div>
        </div>
      </div>
      <div
        className={cn(
          cardClass,
          "absolute -left-40 top-1/2 hidden items-center gap-2.5 py-2.5 pl-2.5 pr-4 lg:flex",
        )}
      >
        <span className="grid size-8 place-items-center rounded-full bg-success-soft text-success">
          <Check className="size-4" strokeWidth={2.5} />
        </span>
        <span className="text-sm">
          <span className="font-semibold">Snacks covered</span>
          <span className="block text-[0.8125rem] text-muted-foreground">for Saturday</span>
        </span>
      </div>
    </div>
  );
}

function Hero(): ReactNode {
  return (
    <section className="relative isolate overflow-hidden">
      <div
        aria-hidden="true"
        className="absolute inset-x-0 top-0 -z-10 h-[34rem] bg-linear-to-b from-accent to-background"
      />
      <div
        className={cn(
          SITE_WIDTH,
          "grid items-center gap-12 pb-12 pt-12 sm:pt-16 lg:grid-cols-[1.1fr_0.9fr] lg:gap-10 lg:pb-20 lg:pt-20",
        )}
      >
        <div className="text-center lg:text-left">
          <p className={pillClass("outline", "px-3 py-1 text-[0.8125rem]")}>
            For youth teams, coaches and parents
          </p>
          <h1 className="mt-5 font-display text-[2.75rem] font-bold leading-[1.02] tracking-[-0.035em] sm:text-6xl lg:text-[4.25rem]">
            Don&apos;t forget <span className="text-primary">snack day.</span>
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-[1.0625rem] leading-7 text-muted-foreground sm:text-lg sm:leading-8 lg:mx-0">
            The schedule, the RSVPs and who brings what, in one calm place. Every family knows the
            plan before the first pitch.
          </p>
          <div className="mt-8 flex flex-col items-center gap-4 sm:flex-row sm:justify-center lg:justify-start">
            <ButtonLink className="w-full sm:w-auto" href={START_HREF} size="lg">
              Start your team
              <ArrowRight aria-hidden="true" className="size-4.5" strokeWidth={2.25} />
            </ButtonLink>
            <a
              className="text-[0.9375rem] font-semibold text-foreground underline-offset-4 hover:underline"
              href="#how-it-works"
            >
              See how it works
            </a>
          </div>
          <p className="mt-6 text-[0.8125rem] text-muted-foreground">
            Children never need an account. No ads, no trackers.
          </p>
        </div>
        <figure>
          <div aria-hidden="true">
            <PhonePreview />
          </div>
          <figcaption className="sr-only">
            A preview of the Snackday home screen: the next game, an RSVP control and your snack
            duty.
          </figcaption>
        </figure>
      </div>
    </section>
  );
}

interface Feature {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly copy: string;
}

const features: readonly Feature[] = [
  {
    icon: CalendarDays,
    title: "One schedule, always current",
    copy: "Practices and games in one list. Families RSVP on the event, and the coach sees the count.",
  },
  {
    icon: Cookie,
    title: "Snack duty, sorted",
    copy: "Snacks, scorebook and field setup. Families claim a job in one tap, and everyone sees who has it.",
  },
  {
    icon: ShieldCheck,
    title: "Families first",
    copy: "Guardians join with one link. Children never need an account, and their details stay on the team.",
  },
];

function Features(): ReactNode {
  return (
    <section
      aria-labelledby="made-for-title"
      className={cn(SITE_WIDTH, "pb-16 pt-8 sm:pb-20 sm:pt-12")}
    >
      <div className="max-w-2xl">
        <h2
          className="font-display text-3xl font-bold tracking-tight sm:text-4xl"
          id="made-for-title"
        >
          Made for real team life.
        </h2>
        <p className="mt-3 text-[1.0625rem] leading-7 text-muted-foreground">
          The weekly jobs of a rec team, without the group-text spiral.
        </p>
      </div>
      <div className="mt-10 grid gap-3 md:grid-cols-3 md:gap-5">
        {features.map(({ icon: Icon, title, copy }) => (
          <article className={cn(cardClass, "p-5 sm:p-6")} key={title}>
            <span className="grid size-11 place-items-center rounded-xl bg-accent text-accent-foreground">
              <Icon aria-hidden="true" className="size-5" strokeWidth={1.9} />
            </span>
            <h3 className="mt-4 text-[1.0625rem] font-semibold">{title}</h3>
            <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted-foreground">{copy}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

const steps = [
  {
    title: "Create your team",
    copy: "Add your season and your practice and game times. It takes a few minutes.",
  },
  {
    title: "Invite families",
    copy: "Send each family one link. They join the team in a minute.",
  },
  {
    title: "Everyone knows the plan",
    copy: "Each family sees the next event, their RSVP and their duty the moment they open the app.",
  },
] as const;

function HowItWorks(): ReactNode {
  return (
    <section
      aria-labelledby="how-it-works-title"
      className="scroll-mt-20 border-y border-border bg-card"
      id="how-it-works"
    >
      <div className={cn(SITE_WIDTH, "py-16 sm:py-20")}>
        <h2
          className="font-display text-3xl font-bold tracking-tight sm:text-4xl"
          id="how-it-works-title"
        >
          How it works
        </h2>
        <ol className="mt-10 grid gap-8 md:grid-cols-3 md:gap-6">
          {steps.map((step, index) => (
            <li className="flex gap-4 md:flex-col md:gap-0" key={step.title}>
              <span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary font-display text-lg font-bold text-primary-foreground tabular-nums">
                {index + 1}
              </span>
              <div className="md:mt-5">
                <h3 className="text-[1.0625rem] font-semibold">{step.title}</h3>
                <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted-foreground">
                  {step.copy}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function ClosingCall(): ReactNode {
  return (
    <section className={cn(SITE_WIDTH, "py-16 sm:py-20")}>
      <div className="rounded-3xl bg-primary px-6 py-12 text-center text-primary-foreground sm:px-12">
        <h2 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">
          Ready for the season?
        </h2>
        <p className="mx-auto mt-3 max-w-lg text-[1.0625rem] leading-7 text-primary-foreground/85">
          Set up your team tonight. Families get the plan tomorrow.
        </p>
        <ButtonLink
          className="mt-8 border-0 bg-card text-primary hover:bg-card/90"
          href={START_HREF}
          size="lg"
          variant="secondary"
        >
          Start your team
        </ButtonLink>
      </div>
    </section>
  );
}

function HomePage(): ReactNode {
  return (
    <>
      <Hero />
      <Features />
      <HowItWorks />
      <ClosingCall />
    </>
  );
}

const page: PageDef<"/"> = {
  component: HomePage,
  metadata: () => ({
    title: "Snackday — youth sports, minus the chaos",
    description:
      "Simple team schedules, rosters, volunteer duties, and snack coordination for youth sports families.",
    links: [{ rel: "canonical", href: "/" }],
  }),
};

export default page;
