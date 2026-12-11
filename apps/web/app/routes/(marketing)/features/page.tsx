import type { ReactNode } from "react";

import type { PageDef } from "@lesto/web";
import type { LucideIcon } from "lucide-react";
import { Camera, ClipboardList, Cookie, CalendarDays, PenLine, Users } from "lucide-react";

import { ButtonLink } from "../../../components/ui/button";
import { cardClass } from "../../../components/ui/styles";
import { cn } from "../../../lib/utils";

const features: readonly (readonly [LucideIcon, string, string])[] = [
  [
    Users,
    "A roster built around families",
    "Invite guardians once, keep household relationships clear, and never require a five-year-old to manage an account.",
  ],
  [
    CalendarDays,
    "Schedules that stay useful",
    "Bring practices, games, reminders, and calendar workflows into one season view.",
  ],
  [
    ClipboardList,
    "Every volunteer role",
    "Make room for scorekeepers, snack families, field crews, photographers, and whatever your league calls them.",
  ],
  [
    Cookie,
    "Snack duty without the group-text spiral",
    "Assign, remind, and make swaps visible so everyone knows what is covered.",
  ],
  [
    PenLine,
    "Signatures in one place",
    "Give organizers a clear home for the forms and acknowledgements a season requires.",
  ],
  [
    Camera,
    "Memories for the team",
    "Share team photos with privacy-aware access designed around the people who belong there.",
  ],
];

const page: PageDef<"/features"> = {
  component: (): ReactNode => (
    <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 sm:py-20 lg:px-10">
      <div className="max-w-2xl">
        <p className="text-sm font-semibold text-primary">What teams need</p>
        <h1 className="mt-3 font-display text-[2.5rem] font-bold leading-[1.05] tracking-[-0.03em] sm:text-6xl">
          Less admin. More playing.
        </h1>
        <p className="mt-5 text-[1.0625rem] leading-7 text-muted-foreground sm:text-lg sm:leading-8">
          Snackday focuses on the work recreational teams do every week—not a pile of features built
          for recruiting.
        </p>
      </div>
      <section
        aria-label="Snackday features"
        className="mt-12 grid gap-3 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3"
      >
        {features.map(([Icon, title, description]) => (
          <article className={cn(cardClass, "p-5 sm:p-6")} key={title}>
            <span className="grid size-11 place-items-center rounded-xl bg-accent text-accent-foreground">
              <Icon aria-hidden="true" className="size-5" strokeWidth={1.9} />
            </span>
            <h2 className="mt-4 text-[1.0625rem] font-semibold">{title}</h2>
            <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted-foreground">{description}</p>
          </article>
        ))}
      </section>
      <div className="mt-14 flex flex-col items-start gap-4 rounded-2xl border border-border bg-card p-6 shadow-card sm:flex-row sm:items-center sm:justify-between sm:p-8">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight">Try it with your team</h2>
          <p className="mt-1 text-[0.9375rem] text-muted-foreground">
            Create a team, invite a family, and see the plan come together.
          </p>
        </div>
        <ButtonLink href="/app">Start your team</ButtonLink>
      </div>
    </div>
  ),
  metadata: () => ({
    title: "Features for youth sports teams — Snackday",
    description:
      "Family-friendly rosters, schedules, volunteer duties, snack coordination, signatures, and team memories.",
    links: [{ rel: "canonical", href: "/features" }],
  }),
};

export default page;
