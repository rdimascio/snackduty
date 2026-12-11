import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Locator, Page } from "playwright-core";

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
const LESSONS_PATH = "/app/lessons";

type FixtureLesson = (typeof PATH_LESSONS)[number];

function mediaBase(lesson: FixtureLesson): string {
  return `/media/lessons/${FALCONS.teamId}/${lesson.seriesId}/${lesson.slug}`;
}

function videoPath(lesson: FixtureLesson): string {
  return `${mediaBase(lesson)}/video`;
}

function captionsPath(lesson: FixtureLesson): string {
  return `${mediaBase(lesson)}/captions/en`;
}

/** Waits for the hydrated path, opens the first node in `state`, and returns the lesson dialog. */
async function openNode(page: Page, state: string): Promise<Locator> {
  const node = main(page)
    .locator(`ol[aria-label="Lesson path"] button[aria-label$="${state}"]:not([disabled])`)
    .first();
  await node.click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  return dialog;
}

async function closeLesson(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Close lesson" }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
}

async function answerQuestion(
  page: Page,
  dialog: Locator,
  choice: string,
  verdict: string,
  feedback: string,
): Promise<void> {
  await dialog
    .getByRole("group", { name: "Answers" })
    .getByRole("button", { name: choice })
    .click();
  const saved = page.waitForResponse((response) => response.url().endsWith(ANSWERS));
  await dialog.getByRole("button", { name: "Check", exact: true }).click();
  expect((await saved).status()).toBe(200);
  const sheet = dialog.getByRole("status");
  await sheet.getByText(verdict).waitFor();
  expect(await sheet.innerText()).toContain(feedback);
  await dialog.getByRole("button", { name: "Continue" }).click();
}

async function sameOriginMedia(page: Page, path: string, range?: string) {
  return page.evaluate(
    async ({ target, bytes }) => {
      const response = await fetch(target, {
        credentials: "same-origin",
        ...(bytes === undefined ? {} : { headers: { range: bytes } }),
      });
      const body = await response.arrayBuffer();
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        range: response.headers.get("content-range"),
        size: body.byteLength,
      };
    },
    { target: path, bytes: range },
  );
}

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

  test("Home links in-app to the lessons; the player streams same-origin video, takes one question per screen, and finishing the first lesson unlocks the second, which stays done after a reload", async () => {
    await asRole(scenario(), "parent", async (session) => {
      const { page } = session;
      await session.open("/app");
      const card = main(page).locator('section[aria-label="Lessons"]');
      await card.waitFor();
      expect(
        await card
          .locator("a")
          .evaluateAll((links) =>
            links.map((link) => [link.getAttribute("href"), link.getAttribute("target")]),
          ),
      ).toEqual([[LESSONS_PATH, null]]);
      await Promise.all([
        page.waitForURL((url) => url.pathname === LESSONS_PATH),
        card.getByRole("link", { name: /Start lesson/ }).click(),
      ]);
      await page.waitForLoadState("load");

      const steps = main(page).locator('ol[aria-label="Lesson path"] > li');
      await openNode(page, "Up next");
      await closeLesson(page);
      expect(await steps.allTextContents()).toEqual([
        expect.stringContaining("Up next"),
        expect.stringContaining("Locked"),
      ]);

      const first = await openNode(page, "Up next");
      const video = first.locator("video");
      expect(await video.getAttribute("src")).toBe(videoPath(FIXTURE_LESSON));
      expect(await first.locator("track").getAttribute("src")).toBe(captionsPath(FIXTURE_LESSON));
      expect(await sameOriginMedia(page, videoPath(FIXTURE_LESSON), "bytes=0-9")).toEqual({
        status: 206,
        type: "video/webm",
        range: expect.stringMatching(/^bytes 0-9\/\d+$/u),
        size: 10,
      });
      expect(await sameOriginMedia(page, captionsPath(FIXTURE_LESSON))).toMatchObject({
        status: 200,
        type: "text/vtt; charset=utf-8",
      });
      await first.getByText("Read along").click();
      await first.getByText("Get in ready position and watch the ball.").waitFor();

      await first.getByRole("button", { name: "Start quiz" }).click();
      await first.getByText("Question 1 of 2").waitFor();
      await first
        .getByRole("heading", { name: "Where are your hands in ready position?" })
        .waitFor();
      expect(await first.getByText("What do you watch as the pitch comes in?").count()).toBe(0);
      await answerQuestion(page, first, "On your hips", "Not quite", "Try again: hands out front.");
      await first.getByText("Question 1 of 2").waitFor();
      await answerQuestion(
        page,
        first,
        "Out in front, glove open",
        "Nice!",
        "Yes, glove open and ready.",
      );
      await first.getByText("Question 2 of 2").waitFor();
      await answerQuestion(page, first, "The ball", "Nice!", "Yes, eyes on the ball.");
      await first.getByRole("heading", { name: "Lesson complete!" }).waitFor();
      expect(await first.getByRole("list", { name: "Skills you practiced" }).innerText()).toContain(
        "Ready position",
      );
      await first.getByRole("button", { name: "Back to path" }).click();
      await first.waitFor({ state: "detached" });

      const second = await openNode(page, "Up next");
      expect(await second.locator("video").getAttribute("src")).toBe(
        videoPath(SECOND_FIXTURE_LESSON),
      );
      await second.getByRole("button", { name: "Start quiz" }).click();
      await answerQuestion(page, second, "First base", "Nice!", "Yes, run to first.");
      await second.getByRole("heading", { name: "Lesson complete!" }).waitFor();

      await session.open(LESSONS_PATH);
      await openNode(page, "Done");
      await closeLesson(page);
      expect(await steps.allTextContents()).toEqual([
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
