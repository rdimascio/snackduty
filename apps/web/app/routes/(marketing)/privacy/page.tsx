import type { ReactNode } from "react";

import type { PageDef } from "@lesto/web";
import { TriangleAlert } from "lucide-react";

import { linkClass } from "../../../components/ui/styles";
import { REEL_MEDIA_ORIGIN } from "../../../server/content-security-policy";

const REEL_MEDIA_HOST = new URL(REEL_MEDIA_ORIGIN).host;
const PRIVACY_CONTACT_EMAIL = "privacy@snackduty.com";

interface PolicySection {
  readonly heading: string;
  readonly points: readonly string[];
}

const sections: readonly PolicySection[] = [
  {
    heading: "Who uses Snackday",
    points: [
      "Snackday is for adults: coaches, guardians and other team adults. Children do not get accounts and do not sign in.",
      "A guardian or a coach adds a child to a team. Only adults give us information about a child.",
    ],
  },
  {
    heading: "What we keep about adults",
    points: [
      "Your name and the email address you sign in with.",
      "Which teams you belong to, your role on each team, and the children you are a guardian of.",
      "Your RSVPs, the duties you claim, and the invitations you send or accept.",
      "A record that you confirmed you are an adult, and when.",
    ],
  },
  {
    heading: "What we keep about children",
    points: [
      "Their name and, if an adult enters it, their birth date.",
      "The teams and seasons they are on, attendance and RSVPs, and their guardians.",
      "Answers to team lessons and the skill ratings that come from them.",
      "Coaches see only the children on their own teams. Other families see only what a team shares with them.",
    ],
  },
  {
    heading: "What we do not do",
    points: [
      "We do not sell personal information or use it for advertising.",
      "We do not put children's information in logs, analytics or notification previews.",
      "We do not load scripts or trackers from other companies.",
    ],
  },
  {
    heading: "Who else handles data",
    points: [
      "Our email provider delivers sign-in links and team invitations. It receives the recipient's address and the email text.",
      "Our hosting provider runs the servers and stores the database.",
      `Snackday's servers load lesson videos and pictures from ${REEL_MEDIA_HOST} and pass them to you, so your browser never connects to it.`,
    ],
  },
  {
    heading: "How long we keep data, and how to erase it",
    points: [
      "We keep data while your account or team uses it.",
      "On the Account page, a guardian invited by another adult can erase the data of a child who is on one team. For a child on several teams, email us and we erase it by hand. Any adult can erase their own account.",
      "Erasing a child removes their name, birth date, attendance, RSVPs, lesson answers and ratings. It cannot be undone.",
      "Erasing an account removes your name, email addresses, sign-in methods and team access. Team records you created keep a placeholder name.",
    ],
  },
];

function PrivacyPage(): ReactNode {
  return (
    <article className="mx-auto max-w-[65ch] px-4 py-14 sm:px-6 sm:py-20">
      <p
        className="mb-8 flex items-start gap-2.5 rounded-xl bg-warning-soft px-3.5 py-3 text-sm font-medium text-warning"
        role="note"
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2} />
        Draft. This policy has not had a legal review yet.
      </p>
      <h1 className="font-display text-[1.75rem] font-bold leading-tight tracking-tight sm:text-[2.5rem]">
        Privacy policy
      </h1>
      <p className="mt-4 text-[1.0625rem] leading-7 text-muted-foreground">
        Snackday helps youth sports teams run their season. This page says what we keep, why, and
        how you erase it.
      </p>
      {sections.map((section) => (
        <section className="mt-10 border-t border-border pt-8" key={section.heading}>
          <h2 className="font-display text-lg font-bold tracking-tight">{section.heading}</h2>
          <ul className="mt-3 list-disc space-y-2.5 pl-5 text-[0.9375rem] leading-7 text-foreground/85 marker:text-primary">
            {section.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </section>
      ))}
      <section className="mt-10 rounded-2xl border border-border bg-card p-5 shadow-card sm:p-6">
        <h2 className="font-display text-lg font-bold tracking-tight">Contact</h2>
        <p className="mt-2 text-[0.9375rem] leading-7 text-muted-foreground">
          Questions, or a request to see, correct or erase data? Email{" "}
          <a className={linkClass} href={`mailto:${PRIVACY_CONTACT_EMAIL}`}>
            {PRIVACY_CONTACT_EMAIL}
          </a>
          .
        </p>
      </section>
    </article>
  );
}

const page: PageDef<"/privacy"> = {
  component: PrivacyPage,
  metadata: () => ({
    title: "Privacy — Snackday",
    description: "What Snackday keeps about adults and children, and how to erase it.",
  }),
};

export default page;
