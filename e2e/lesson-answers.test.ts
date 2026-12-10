import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { CHILDREN, FALCONS, main, mainText, persona } from "./support/pages";
import { cardWriteRows, correctAnswer, lessonAnswersPath } from "./support/lessons";
import { FIXTURE_LESSON, SECOND_FIXTURE_LESSON } from "./support/reel-fixture";
import { useScenario } from "./support/scenario";
import { asRole, refused } from "./support/session";
import type { Role } from "./support/session";

setDefaultTimeout(90_000);

const ANSWERS = lessonAnswersPath(FALCONS.teamId);
const CURRENT_LESSON = `/api/teams/${FALCONS.teamId}/lessons/current`;
const FIXTURE_TITLE = FIXTURE_LESSON.title;
const PATH_LESSONS = [FIXTURE_LESSON, SECOND_FIXTURE_LESSON] as const;

interface RefusalCase {
  readonly role: Role;
  readonly who: string;
  readonly participantId: string;
  readonly child: string;
  readonly status: number;
  readonly error: string;
}

const REFUSALS: readonly RefusalCase[] = [
  {
    role: "head-coach",
    who: "the Falcons owner",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 404,
    error: "participant not found",
  },
  {
    role: "co-coach",
    who: "the Falcons co-coach",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 404,
    error: "participant not found",
  },
  {
    role: "team-member",
    who: "a Falcons adult with no child",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 404,
    error: "participant not found",
  },
  {
    role: "parent",
    who: "a Falcons guardian of another family",
    participantId: CHILDREN.casey.participantId,
    child: "Casey",
    status: 404,
    error: "participant not found",
  },
  {
    role: "second-adult",
    who: "a Falcons co-coach who guards a child on another team",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 404,
    error: "participant not found",
  },
  {
    role: "second-team-guardian",
    who: "a guardian on the Comets only",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 404,
    error: "team not found",
  },
  {
    role: "stranger",
    who: "a signed-in adult on no team",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 404,
    error: "team not found",
  },
  {
    role: "signed-out",
    who: "a signed-out visitor",
    participantId: CHILDREN.avery.participantId,
    child: "Avery",
    status: 401,
    error: "authentication required",
  },
];

describe("lesson answers: the production card write refuses every adult who is not the child's guardian", () => {
  const scenario = useScenario();

  test("the Falcons lesson path is both local fixture lessons in episode order", async () => {
    await asRole(scenario(), "parent", async (session) => {
      const reply = await session.api("GET", CURRENT_LESSON);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        lessons: PATH_LESSONS.map((lesson) => ({ seriesId: lesson.seriesId, slug: lesson.slug })),
      });
    });
  });

  for (const lesson of PATH_LESSONS) {
    for (const refusal of REFUSALS) {
      test(`${refusal.role}: ${refusal.who} answers ${lesson.slug} correctly for ${refusal.child} and gets ${refusal.status} with no lesson answer and no skill event`, async () => {
        const before = cardWriteRows(scenario(), refusal.participantId);
        await asRole(scenario(), refusal.role, async (session) => {
          const reply = await refused(
            session,
            "POST",
            ANSWERS,
            correctAnswer(refusal.participantId, lesson),
            [refusal.status],
          );
          expect(reply.body).toEqual({ error: refusal.error });
        });
        expect(cardWriteRows(scenario(), refusal.participantId)).toEqual(before);
      });
    }
  }
});

describe("lesson answers: a guardian works through the lesson path in the browser (parent)", () => {
  const scenario = useScenario();

  test("finishing the first lesson unlocks the second, and both stay done after a reload", async () => {
    await asRole(scenario(), "parent", async (session) => {
      await session.open("/app");
      const card = main(session.page).locator('section[aria-label="Lessons"]');
      const steps = card.locator('ol[aria-label="Lesson path"] > li');
      await card.getByText("Up next").waitFor();
      expect(await steps.allInnerTexts()).toEqual([
        expect.stringContaining("Up next"),
        expect.stringContaining("Locked"),
      ]);

      const answerFirst = session.page.waitForResponse((response) =>
        response.url().endsWith(ANSWERS),
      );
      await card
        .locator('ol[aria-label="Lesson questions"] > li')
        .filter({ hasText: "Where are your hands in ready position?" })
        .getByRole("button", { name: "Out in front, glove open" })
        .click();
      expect((await answerFirst).status()).toBe(200);
      const answerSecond = session.page.waitForResponse((response) =>
        response.url().endsWith(ANSWERS),
      );
      await card
        .locator('ol[aria-label="Lesson questions"] > li')
        .filter({ hasText: "What do you watch as the pitch comes in?" })
        .getByRole("button", { name: "The ball" })
        .click();
      expect((await answerSecond).status()).toBe(200);

      await steps.nth(1).getByText("Up next").waitFor();
      await steps.nth(1).getByRole("button").click();
      const answerThird = session.page.waitForResponse((response) =>
        response.url().endsWith(ANSWERS),
      );
      await card.getByRole("button", { name: "First base" }).click();
      expect((await answerThird).status()).toBe(200);
      await card.getByText("Yes, run to first.").waitFor();

      await session.open("/app");
      await card.getByText("Done").first().waitFor();
      expect(await steps.allInnerTexts()).toEqual([
        expect.stringContaining("Done"),
        expect.stringContaining("Done"),
      ]);
    });

    expect(
      cardWriteRows(scenario(), CHILDREN.avery.participantId).answers.map((row) => [
        row.episode_slug,
        row.quiz_id,
        row.outcome,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [FIXTURE_LESSON.slug, FIXTURE_LESSON.quizId, "correct"],
        [FIXTURE_LESSON.slug, "e2e-eyes-check", "correct"],
        [SECOND_FIXTURE_LESSON.slug, SECOND_FIXTURE_LESSON.quizId, "correct"],
      ]),
    );
  });
});

describe("lesson answers: a guardian answers for their own child (parent)", () => {
  const scenario = useScenario();

  test("answers for their second child, and the same write for another family's child or a child on another team is refused (404): proves the guardian write guard", async () => {
    const blakeBefore = cardWriteRows(scenario(), CHILDREN.blake.participantId);
    const others = [CHILDREN.casey, CHILDREN.quinn] as const;
    const othersBefore = others.map((child) => cardWriteRows(scenario(), child.participantId));
    await asRole(scenario(), "parent", async (session) => {
      for (const other of others) {
        const reply = await refused(
          session,
          "POST",
          ANSWERS,
          correctAnswer(other.participantId),
          [404],
        );
        expect(reply.body).toEqual({ error: "participant not found" });
      }
      const reply = await session.api("POST", ANSWERS, correctAnswer(CHILDREN.blake.participantId));
      expect(reply.status).toBe(200);
    });
    expect(others.map((child) => cardWriteRows(scenario(), child.participantId))).toEqual(
      othersBefore,
    );
    expect(cardWriteRows(scenario(), CHILDREN.blake.participantId).answers).toEqual([
      ...blakeBefore.answers,
      expect.objectContaining({
        quiz_id: FIXTURE_LESSON.quizId,
        outcome: "correct",
        recorded_by_person_id: persona("parent").personId,
      }),
    ]);
  });

  test("the answer and its skill event are stored, and a fresh load shows the answer", async () => {
    const before = cardWriteRows(scenario(), CHILDREN.avery.participantId);
    expect(before.answers).toEqual([]);

    await asRole(scenario(), "parent", async (session) => {
      const reply = await session.api("POST", ANSWERS, correctAnswer(CHILDREN.avery.participantId));
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        answer: {
          participantId: CHILDREN.avery.participantId,
          quizId: FIXTURE_LESSON.quizId,
          outcome: "correct",
        },
      });
    });

    await asRole(scenario(), "parent", async (session) => {
      await session.open("/app");
      expect(await mainText(session.page)).toContain(FIXTURE_TITLE);
      const reply = await session.api("GET", CURRENT_LESSON);
      expect(reply.status).toBe(200);
      const progress = (
        reply.body as {
          progress: { participantId: string; answers: { quizId: string; outcome: string }[] }[];
        }
      ).progress.find((entry) => entry.participantId === CHILDREN.avery.participantId);
      expect(progress?.answers).toEqual([
        expect.objectContaining({ quizId: FIXTURE_LESSON.quizId, outcome: "correct" }),
      ]);
    });

    const after = cardWriteRows(scenario(), CHILDREN.avery.participantId);
    expect(after.answers).toEqual([
      expect.objectContaining({
        series_id: FIXTURE_LESSON.seriesId,
        episode_slug: FIXTURE_LESSON.slug,
        quiz_id: FIXTURE_LESSON.quizId,
        answer_index: FIXTURE_LESSON.correctAnswer,
        outcome: "correct",
        recorded_by_person_id: persona("parent").personId,
      }),
    ]);
    const added = after.events.filter(
      (row) => !before.events.some((previous) => previous.id === row.id),
    );
    expect(added).toHaveLength(1);
    expect(JSON.parse(added[0]?.event ?? "{}")).toMatchObject({
      type: "check_passed",
      skill: "infield.ready-position",
      source: {
        kind: "reel-episode",
        id: `${FIXTURE_LESSON.seriesId}/${FIXTURE_LESSON.slug}`,
        itemId: FIXTURE_LESSON.quizId,
      },
    });
  });
});
