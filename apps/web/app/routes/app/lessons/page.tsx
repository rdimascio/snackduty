import type { ReactNode } from "react";

import type { Context, PageDef, PageProps } from "@lesto/web";

import { EmptyState } from "../../../components/states/empty-state";
import { ButtonLink } from "../../../components/ui/button";
import { PageHeader } from "../../../components/ui/page-header";
import LessonExperienceIsland from "../../../islands/lesson-experience";
import { appServices } from "../../../lib/server/app-services";
import { authenticatedAdult } from "../../../lib/server/identity";
import { listAccessibleTeams } from "../../../lib/server/team-reads";
import { loadLessonExperience } from "../../../lessons/lesson-page-data";
import type { LessonExperienceData } from "../../../lessons/lesson-page-data";
import { lessonServicesFrom } from "../../../lessons/lessons";
import { requestOrganizationId } from "../../../tenant/tenant";
import { NotFoundState } from "../../not-found";

type LessonsPageData =
  | { readonly state: "signed-out" }
  | { readonly state: "not-found" }
  | { readonly state: "no-team" }
  | { readonly state: "empty"; readonly teamName: string }
  | {
      readonly state: "ready";
      readonly teamName: string;
      readonly experience: LessonExperienceData;
      readonly startKey?: string;
    };

function startKeyOf(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

const load = async (c: Context<"/app/lessons">): Promise<LessonsPageData> => {
  const services = appServices(c);
  if (services === undefined) return { state: "signed-out" };
  const lessons = lessonServicesFrom(c);
  if (lessons === undefined) {
    c.status(404);
    return { state: "not-found" };
  }
  const identity = await authenticatedAdult(services.db, services.sessions, c.header("cookie"));
  if (identity === undefined) return { state: "signed-out" };

  const organizationId = await requestOrganizationId(services.db, c);
  const [first] = await listAccessibleTeams(services.db, identity.person.id, organizationId);
  if (first === undefined) return { state: "no-team" };
  const experience = await loadLessonExperience(lessons, identity.person.id, {
    teamId: first.team.id,
    organizationId,
  });
  if (experience === undefined) return { state: "empty", teamName: first.team.name };
  const startKey = startKeyOf(c.query("lesson"));
  return {
    state: "ready",
    teamName: first.team.name,
    experience,
    ...(startKey === undefined ? {} : { startKey }),
  };
};

function LessonsIntro({ context, description }: { context?: string; description?: string }) {
  return <PageHeader context={context} description={description} title="Lessons" />;
}

function Lessons(data: PageProps<typeof load>): ReactNode {
  if (data.state === "not-found") return <NotFoundState />;
  if (data.state === "signed-out") {
    return (
      <div>
        <LessonsIntro description="Sign in to watch lessons with your team." />
        <div className="mt-8">
          <EmptyState
            action={<ButtonLink href="/sign-in">Sign in</ButtonLink>}
            description="Lessons follow your player's progress, so nothing is shown until you sign in."
            title="Signed out"
          />
        </div>
      </div>
    );
  }
  if (data.state === "no-team") {
    return (
      <div>
        <LessonsIntro />
        <div className="mt-8">
          <EmptyState description="Join a team to watch its lessons." title="No team yet" />
        </div>
      </div>
    );
  }
  if (data.state === "empty") {
    return (
      <div>
        <LessonsIntro context={data.teamName} />
        <div className="mt-8">
          <EmptyState
            description="New lessons show up here when they are ready."
            title="No lessons right now"
          />
        </div>
      </div>
    );
  }
  const { experience } = data;
  return (
    <div>
      <p className="text-[0.8125rem] font-medium text-muted-foreground">{data.teamName}</p>
      <div className="mt-3">
        <LessonExperienceIsland
          answers={experience.answers}
          lessons={experience.lessons}
          players={experience.players}
          seriesTitle={experience.seriesTitle}
          teamId={experience.teamId}
          {...(data.startKey === undefined ? {} : { startKey: data.startKey })}
        />
      </div>
    </div>
  );
}

const page: PageDef<"/app/lessons", LessonsPageData> = {
  component: Lessons,
  load,
  metadata: () => ({
    title: "Lessons — Snackday",
    description: "Watch Coach Blooper's lessons and answer the quiz with your player.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
