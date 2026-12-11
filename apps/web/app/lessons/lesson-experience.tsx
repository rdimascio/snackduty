import type { ReactNode, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import {
  ArrowLeft,
  BookOpenText,
  Check,
  Clapperboard,
  Lock,
  Play,
  Sparkles,
  Star,
  Target,
  Trophy,
  X,
} from "lucide-react";

import { Avatar } from "../components/ui/avatar";
import { cn } from "../lib/utils";
import { refreshPlayerCard } from "../skills/player-card-updates";
import { CoachMascot } from "./coach-mascot";
import {
  episodeKey,
  formatLessonDuration,
  mergeLessonAnswer,
  submitLessonAnswer,
} from "./lesson-answers";
import type { AnswerPoster, LessonAnswerResult, PlayerCardRefresher } from "./lesson-answers";
import {
  NODE_LABELS,
  completedCount,
  findLesson,
  firstOpenQuestion,
  firstTryPercent,
  formatClock,
  isOpenNode,
  laneOf,
  nodeStates,
  progressSteps,
  progressValue,
} from "./lesson-experience-model";
import type {
  LessonExperienceProps,
  LessonPlayerEntry,
  NodeState,
  PlayerView,
} from "./lesson-experience-model";

const CHOICE_LETTERS = "ABCD";

const CHOICE_KEYS = ["1", "2", "3", "4"] as const;

const OPEN_DOCUMENT_CLASS = "lesson-open";

function choiceLetter(index: number): string {
  return CHOICE_LETTERS[index] ?? String(index + 1);
}

function firstName(label: string): string {
  return label.trim().split(/\s+/u)[0] ?? label;
}

function SeriesPill({ children }: { children: ReactNode }): ReactNode {
  return (
    <p className="lesson-pill">
      <Sparkles aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
      {children}
    </p>
  );
}

function bubbleText(
  lessons: readonly LessonPlayerEntry[],
  states: readonly NodeState[],
  playerLabel: string | undefined,
): string {
  if (playerLabel === undefined) {
    return "Hi! I'm Coach Blooper. Tap any lesson to watch it with your team.";
  }
  const next = lessons[states.indexOf("next")];
  const name = firstName(playerLabel);
  if (next === undefined) return `You did it, ${name}! Every lesson is done. Watch one again?`;
  return `Hey ${name}! Next up: ${next.title} Let's play ball!`;
}

function PlayerPicker({
  players,
  participantId,
  onChange,
}: {
  players: LessonExperienceProps["players"];
  participantId: string | undefined;
  onChange?: (participantId: string) => void;
}): ReactNode {
  const current = players.find((player) => player.participantId === participantId);
  if (current === undefined) return null;
  if (players.length > 1 && onChange !== undefined) {
    return (
      <label className="lesson-picker">
        <span className="lesson-picker-label">Answering for</span>
        <select
          className="lesson-picker-select"
          onChange={(event) => onChange(event.currentTarget.value)}
          value={participantId}
        >
          {players.map((player) => (
            <option key={player.participantId} value={player.participantId}>
              {player.label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <p className="lesson-picker">
      <Avatar name={current.label} size="sm" />
      <span className="truncate">Answering for {current.label}</span>
    </p>
  );
}

function NodeIcon({ state }: { state: NodeState }): ReactNode {
  if (state === "done") return <Check className="size-8" strokeWidth={3.5} />;
  if (state === "locked") return <Lock className="size-7" strokeWidth={2.75} />;
  if (state === "watch") return <Play className="size-7 translate-x-0.5 fill-current" />;
  return <Star className="size-8 fill-current" strokeWidth={2} />;
}

function nodeName(lesson: LessonPlayerEntry, state: NodeState): string {
  return `Lesson ${lesson.number}: ${lesson.title}. ${NODE_LABELS[state]}`;
}

function finishedLabel(count: number): string {
  return `${count} ${count === 1 ? "player" : "players"} finished`;
}

export function LessonPathView({
  props,
  participantId,
  onParticipant,
  onOpen,
  answers,
}: {
  props: LessonExperienceProps;
  participantId: string | undefined;
  onParticipant?: (participantId: string) => void;
  onOpen?: (lesson: LessonPlayerEntry) => void;
  answers: readonly LessonAnswerResult[];
}): ReactNode {
  const { lessons, players, seriesTitle } = props;
  const states = nodeStates(lessons, answers, participantId);
  const playerLabel = players.find((player) => player.participantId === participantId)?.label;
  const done = completedCount(lessons, answers, participantId);
  return (
    <div className="lesson-surface">
      <header className="lesson-hero">
        <div className="lesson-hero-mascot">
          <CoachMascot className="lesson-mascot-hero" />
        </div>
        <div className="min-w-0">
          <SeriesPill>Lessons with Coach Blooper</SeriesPill>
          <h1 className="lesson-title">{seriesTitle}</h1>
          <p className="lesson-bubble">{bubbleText(lessons, states, playerLabel)}</p>
        </div>
      </header>

      <div className="lesson-toolbar">
        <PlayerPicker
          participantId={participantId}
          players={players}
          {...(onParticipant === undefined ? {} : { onChange: onParticipant })}
        />
        {participantId === undefined ? null : (
          <p className="lesson-stat">
            <Trophy aria-hidden="true" className="size-4" strokeWidth={2.5} />
            {done} of {lessons.length} complete
          </p>
        )}
      </div>

      <ol aria-label="Lesson path" className="lesson-path">
        {lessons.map((lesson, index) => {
          const state = states[index] ?? "locked";
          return (
            <li className="lesson-path-step" data-lane={laneOf(index)} key={episodeKey(lesson)}>
              {state === "next" ? (
                <span aria-hidden="true" className="lesson-start-bubble">
                  Start
                </span>
              ) : null}
              <button
                aria-label={nodeName(lesson, state)}
                className="lesson-node"
                data-state={state}
                disabled={onOpen === undefined || !isOpenNode(state)}
                onClick={() => onOpen?.(lesson)}
                type="button"
              >
                <NodeIcon state={state} />
              </button>
              <div className="lesson-node-label">
                <p className="lesson-node-meta">
                  Lesson {lesson.number} · {formatLessonDuration(lesson.durationSeconds)}
                </p>
                <p className="lesson-node-title">{lesson.title}</p>
                <span className="lesson-node-state" data-state={state}>
                  {NODE_LABELS[state]}
                </span>
                {lesson.completedParticipants === undefined ? null : (
                  <p className="lesson-node-meta">{finishedLabel(lesson.completedParticipants)}</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {players.length === 0 ? (
        <p className="lesson-note">
          A guardian answers the quiz for their own player. You can watch every lesson.
        </p>
      ) : null}
    </div>
  );
}

function LessonTopBar({
  lesson,
  view,
  onClose,
}: {
  lesson: LessonPlayerEntry;
  view: PlayerView;
  onClose: () => void;
}): ReactNode {
  return (
    <div className="lesson-topbar">
      <button aria-label="Close lesson" className="lesson-close" onClick={onClose} type="button">
        <X aria-hidden="true" className="size-6" strokeWidth={3} />
      </button>
      <progress
        aria-label="Lesson progress"
        className="lesson-progress"
        max={progressSteps(lesson)}
        value={progressValue(lesson, view)}
      />
    </div>
  );
}

function Transcript({ lesson }: { lesson: LessonPlayerEntry }): ReactNode {
  if (lesson.transcript.length === 0) return null;
  return (
    <details className="lesson-transcript">
      <summary className="lesson-transcript-summary">
        <BookOpenText aria-hidden="true" className="size-5" strokeWidth={2.5} />
        Read along
      </summary>
      <ol className="lesson-transcript-lines">
        {lesson.transcript.map((line, index) => (
          <li key={`${index}-${line.who}`}>
            <span className="lesson-transcript-who">{line.who}</span> {line.text}
          </li>
        ))}
      </ol>
    </details>
  );
}

function WatchStep({
  lesson,
  headingRef,
}: {
  lesson: LessonPlayerEntry;
  headingRef: RefObject<HTMLHeadingElement | null>;
}): ReactNode {
  return (
    <div className="lesson-stage">
      <SeriesPill>
        Lesson {lesson.number} · {formatLessonDuration(lesson.durationSeconds)}
      </SeriesPill>
      <h2 className="lesson-step-title" ref={headingRef} tabIndex={-1}>
        {lesson.title}
      </h2>
      <div className="lesson-video-card">
        {lesson.videoPath === undefined ? (
          <img
            alt={`Poster for ${lesson.title}`}
            className="lesson-video"
            loading="lazy"
            src={lesson.posterUrl}
          />
        ) : (
          <video
            aria-label={`Video: ${lesson.title}`}
            className="lesson-video"
            controls
            playsInline
            poster={lesson.posterUrl}
            preload="metadata"
            src={lesson.videoPath}
          >
            {lesson.captions.map((caption, index) => (
              <track
                default={index === 0}
                key={caption.lang}
                kind="captions"
                label={caption.label}
                src={caption.src}
                srcLang={caption.lang}
              />
            ))}
          </video>
        )}
      </div>
      <Transcript lesson={lesson} />
    </div>
  );
}

function tileState(view: PlayerView, index: number): "correct" | "wrong" | undefined {
  if (view.result === undefined || view.selected !== index) return undefined;
  return view.result.outcome === "correct" ? "correct" : "wrong";
}

function QuizStep({
  lesson,
  view,
  pending,
  onSelect,
  headingRef,
}: {
  lesson: LessonPlayerEntry;
  view: PlayerView;
  pending: boolean;
  onSelect: (index: number) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}): ReactNode {
  const item = lesson.quiz[view.question];
  if (item === undefined) return null;
  const locked = pending || view.result !== undefined;
  return (
    <div className="lesson-stage">
      <p className="lesson-question-count">
        Question {view.question + 1} of {lesson.quiz.length}
      </p>
      <h2 className="lesson-question" ref={headingRef} tabIndex={-1}>
        {item.prompt}
      </h2>
      <div aria-label="Answers" className="lesson-tiles" role="group">
        {item.choices.map((choice, index) => (
          <button
            aria-pressed={view.selected === index}
            className="lesson-tile"
            data-result={tileState(view, index)}
            disabled={locked}
            key={choice}
            onClick={() => onSelect(index)}
            type="button"
          >
            <span aria-hidden="true" className="lesson-tile-key">
              {choiceLetter(index)}
            </span>
            <span className="min-w-0 flex-1">{choice}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function DoneStep({
  lesson,
  view,
  headingRef,
}: {
  lesson: LessonPlayerEntry;
  view: PlayerView;
  headingRef: RefObject<HTMLHeadingElement | null>;
}): ReactNode {
  return (
    <div className="lesson-stage lesson-done">
      <div aria-hidden="true" className="lesson-confetti">
        {Array.from({ length: 10 }, (_, index) => (
          <span className="lesson-confetti-piece" data-piece={index} key={index} />
        ))}
      </div>
      <CoachMascot className="lesson-mascot-done" mood="cheer" />
      <h2 className="lesson-done-title" ref={headingRef} tabIndex={-1}>
        Lesson complete!
      </h2>
      <p className="lesson-done-lede">{lesson.title}</p>
      <dl className="lesson-stats">
        <div className="lesson-stat-card" data-tone="sun">
          <dt>Right answers</dt>
          <dd>
            <Check aria-hidden="true" className="size-5" strokeWidth={3} />
            {lesson.quiz.length}/{lesson.quiz.length}
          </dd>
        </div>
        <div className="lesson-stat-card" data-tone="field">
          <dt>First try</dt>
          <dd>
            <Target aria-hidden="true" className="size-5" strokeWidth={2.75} />
            {firstTryPercent(lesson, view.missed)}%
          </dd>
        </div>
        <div className="lesson-stat-card" data-tone="sky">
          <dt>Video</dt>
          <dd>
            <Clapperboard aria-hidden="true" className="size-5" strokeWidth={2.5} />
            {formatClock(lesson.durationSeconds)}
          </dd>
        </div>
      </dl>
      {lesson.skills.length === 0 ? null : (
        <div className="lesson-skills">
          <h3 className="lesson-skills-title">Skills you practiced</h3>
          <ul aria-label="Skills you practiced" className="lesson-skill-list">
            {lesson.skills.map((skill) => (
              <li className="lesson-skill" key={skill}>
                <Star aria-hidden="true" className="size-3.5 fill-current" />
                {skill}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function FeedbackSheet({
  result,
  onContinue,
}: {
  result: LessonAnswerResult;
  onContinue: () => void;
}): ReactNode {
  const correct = result.outcome === "correct";
  return (
    <div className="lesson-footer" data-result={correct ? "correct" : "wrong"}>
      <div className="lesson-footer-inner">
        <div className="lesson-feedback" role="status">
          <span aria-hidden="true" className="lesson-feedback-icon">
            {correct ? (
              <Check className="size-7" strokeWidth={4} />
            ) : (
              <X className="size-7" strokeWidth={4} />
            )}
          </span>
          <div className="min-w-0">
            <p className="lesson-feedback-title">{correct ? "Nice!" : "Not quite"}</p>
            <p className="lesson-feedback-text">{result.feedback}</p>
          </div>
        </div>
        <button
          className={cn("lesson-btn", correct ? "lesson-btn-field" : "lesson-btn-red")}
          onClick={onContinue}
          type="button"
        >
          Continue
        </button>
      </div>
    </div>
  );
}

function FooterBar({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="lesson-footer">
      <div className="lesson-footer-inner">{children}</div>
    </div>
  );
}

function LessonPlayer({
  lesson,
  view,
  pending,
  failed,
  canAnswer,
  onClose,
  onStartQuiz,
  onSelect,
  onCheck,
  onContinue,
}: {
  lesson: LessonPlayerEntry;
  view: PlayerView;
  pending: boolean;
  failed: boolean;
  canAnswer: boolean;
  onClose: () => void;
  onStartQuiz: () => void;
  onSelect: (index: number) => void;
  onCheck: () => void;
  onContinue: () => void;
}): ReactNode {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, [view.step, view.question, view.key]);

  return (
    <div
      aria-label={`Lesson: ${lesson.title}`}
      aria-modal="true"
      className="lesson-surface lesson-player"
      role="dialog"
    >
      <div className="lesson-player-body">
        <LessonTopBar lesson={lesson} onClose={onClose} view={view} />
        {view.step === "watch" ? <WatchStep headingRef={headingRef} lesson={lesson} /> : null}
        {view.step === "quiz" ? (
          <QuizStep
            headingRef={headingRef}
            lesson={lesson}
            onSelect={onSelect}
            pending={pending}
            view={view}
          />
        ) : null}
        {view.step === "done" ? (
          <DoneStep headingRef={headingRef} lesson={lesson} view={view} />
        ) : null}
        {failed ? (
          <p className="lesson-alert" role="alert">
            That answer did not save. Try again.
          </p>
        ) : null}
      </div>
      {view.step === "watch" ? (
        <FooterBar>
          {canAnswer ? (
            <>
              <p className="lesson-footer-hint">
                Watch the video, then answer{" "}
                {lesson.quiz.length === 1 ? "1 question" : `${lesson.quiz.length} questions`}.
              </p>
              <button className="lesson-btn lesson-btn-field" onClick={onStartQuiz} type="button">
                Start quiz
              </button>
            </>
          ) : (
            <>
              <p className="lesson-footer-hint">A guardian answers the quiz for their player.</p>
              <button className="lesson-btn lesson-btn-field" onClick={onClose} type="button">
                Back to path
              </button>
            </>
          )}
        </FooterBar>
      ) : null}
      {view.step === "quiz" && view.result === undefined ? (
        <FooterBar>
          <p className="lesson-footer-hint">Pick an answer, then check it.</p>
          <button
            className="lesson-btn lesson-btn-field"
            disabled={view.selected === undefined || pending}
            onClick={onCheck}
            type="button"
          >
            {pending ? "Checking" : "Check"}
          </button>
        </FooterBar>
      ) : null}
      {view.step === "quiz" && view.result !== undefined ? (
        <FeedbackSheet onContinue={onContinue} result={view.result} />
      ) : null}
      {view.step === "done" ? (
        <FooterBar>
          <p className="lesson-footer-hint">Great work! The next lesson is ready on the path.</p>
          <button className="lesson-btn lesson-btn-field" onClick={onClose} type="button">
            <ArrowLeft aria-hidden="true" className="size-5" strokeWidth={3} />
            Back to path
          </button>
        </FooterBar>
      ) : null}
    </div>
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest("button, a, input, select, textarea, summary, video") !== null
  );
}

function startView(
  lesson: LessonPlayerEntry,
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): PlayerView {
  return {
    key: episodeKey(lesson),
    step: "watch",
    question: firstOpenQuestion(lesson, answers, participantId),
    missed: [],
  };
}

export function LessonExperienceShell(props: LessonExperienceProps): ReactNode {
  return (
    <LessonPathView
      answers={props.answers}
      participantId={props.players[0]?.participantId}
      props={props}
    />
  );
}

export function LessonExperience({
  post,
  refreshCard = refreshPlayerCard,
  ...props
}: LessonExperienceProps & {
  readonly post?: AnswerPoster;
  readonly refreshCard?: PlayerCardRefresher;
}): ReactNode {
  const { teamId, lessons, players, startKey } = props;
  const [participantId, setParticipantId] = useState(players[0]?.participantId);
  const [answers, setAnswers] = useState<readonly LessonAnswerResult[]>(props.answers);
  const [view, setView] = useState<PlayerView | undefined>(() => {
    const start = findLesson(lessons, startKey);
    const index = start === undefined ? -1 : lessons.indexOf(start);
    const state = nodeStates(lessons, props.answers, players[0]?.participantId)[index];
    return start === undefined || state === undefined || !isOpenNode(state)
      ? undefined
      : startView(start, props.answers, players[0]?.participantId);
  });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const lesson = findLesson(lessons, view?.key);
  const canAnswer = participantId !== undefined;
  const playerOpen = view !== undefined;

  useEffect(() => {
    const root = document.documentElement;
    if (!playerOpen) return undefined;
    root.classList.add(OPEN_DOCUMENT_CLASS);
    return () => root.classList.remove(OPEN_DOCUMENT_CLASS);
  }, [playerOpen]);

  function close() {
    setView(undefined);
    setFailed(false);
  }

  function select(index: number) {
    if (view === undefined || view.result !== undefined || pending) return;
    setView({ ...view, selected: index });
  }

  async function check() {
    if (view === undefined || lesson === undefined || participantId === undefined) return;
    const item = lesson.quiz[view.question];
    if (item === undefined || view.selected === undefined) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await submitLessonAnswer(
        teamId,
        participantId,
        lesson,
        item.id,
        view.selected,
        post,
      );
      if (result === undefined) {
        setFailed(true);
        return;
      }
      setAnswers((current) => mergeLessonAnswer(current, result));
      setView((current) =>
        current === undefined
          ? current
          : {
              ...current,
              result,
              missed:
                result.outcome === "correct" || current.missed.includes(item.id)
                  ? current.missed
                  : [...current.missed, item.id],
            },
      );
      if (result.outcome === "correct") void refreshCard(teamId, participantId).catch(() => null);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  function advance() {
    if (view === undefined || lesson === undefined || view.result === undefined) return;
    if (view.result.outcome !== "correct") {
      setView({ key: view.key, step: "quiz", question: view.question, missed: view.missed });
      return;
    }
    const next = view.question + 1;
    setView(
      next < lesson.quiz.length
        ? { key: view.key, step: "quiz", question: next, missed: view.missed }
        : { key: view.key, step: "done", question: view.question, missed: view.missed },
    );
  }

  useEffect(() => {
    if (view === undefined || view.step !== "quiz") return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      const choice = CHOICE_KEYS.indexOf(event.key as (typeof CHOICE_KEYS)[number]);
      const item = lesson?.quiz[view.question];
      if (choice !== -1 && item !== undefined && choice < item.choices.length) {
        select(choice);
        return;
      }
      if (event.key !== "Enter") return;
      if (view.result !== undefined) advance();
      else if (view.selected !== undefined && !pending) void check();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <>
      <LessonPathView
        answers={answers}
        onOpen={(entry) => {
          setFailed(false);
          setView(startView(entry, answers, participantId));
        }}
        onParticipant={(next) => {
          setParticipantId(next);
          setView(undefined);
        }}
        participantId={participantId}
        props={props}
      />
      {view === undefined || lesson === undefined ? null : (
        <LessonPlayer
          canAnswer={canAnswer}
          failed={failed}
          lesson={lesson}
          onCheck={() => void check()}
          onClose={close}
          onContinue={advance}
          onSelect={select}
          onStartQuiz={() => setView({ ...view, step: "quiz" })}
          pending={pending}
          view={view}
        />
      )}
    </>
  );
}
