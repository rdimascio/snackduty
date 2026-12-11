import type { ReactNode } from "react";

import { defineIsland } from "@lesto/ui";

import { LessonExperience, LessonExperienceShell } from "../lessons/lesson-experience";
import type { LessonExperienceProps } from "../lessons/lesson-experience-model";

function LessonExperienceIsland(props: LessonExperienceProps): ReactNode {
  return <LessonExperience {...props} />;
}

export default defineIsland({
  component: LessonExperienceIsland,
  fallback: LessonExperienceShell,
  name: "LessonExperience",
});
