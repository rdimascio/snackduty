import type { FormEvent, ReactNode } from "react";
import { useState } from "react";

import { Check, ChevronRight, MapPin, Plus, UserPlus } from "lucide-react";

import { Avatar } from "../components/ui/avatar";
import { DateTile } from "../components/ui/date-tile";
import { SectionHeading } from "../components/ui/page-header";
import { buttonClass, cardClass, noticeClass, pillClass } from "../components/ui/styles";
import type { PillTone } from "../components/ui/styles";
import { cn } from "../lib/utils";
import { fetchTransport, myDuties, openSlotCount, performDutyAction } from "./duties-model";
import type {
  DutiesBoardProps,
  DutiesTransport,
  DutyAction,
  DutyAdultOption,
  DutyOccurrenceView,
  DutySlotView,
} from "./duties-model";

interface Notice {
  readonly ok: boolean;
  readonly message: string;
  readonly stale: boolean;
}

interface BoardControls {
  readonly interactive: boolean;
  readonly pendingOccurrenceId: string | undefined;
  readonly notices: Readonly<Record<string, Notice>>;
  readonly run: (action: DutyAction) => Promise<boolean>;
  readonly reload: () => void;
}

const staticControls: BoardControls = {
  interactive: false,
  pendingOccurrenceId: undefined,
  notices: {},
  run: () => Promise.resolve(false),
  reload: () => undefined,
};

function reloadPage(): void {
  window.location.reload();
}

const formFieldClass =
  "mt-1.5 block min-h-10 w-full rounded-xl border border-input bg-card px-3 py-2 text-base text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/25 disabled:bg-muted disabled:opacity-70 sm:text-sm";

const formLabelClass = "block text-[0.8125rem] font-medium text-foreground";

const cardInset = "px-4 sm:px-5";

const KIND_TONES: Record<string, PillTone> = { game: "game", practice: "green" };

function occurrenceAnchor(occurrenceId: string): string {
  return `duty-occurrence-${occurrenceId}`;
}

function kindLabel(kind: string): string {
  if (kind === "game") return "Game";
  if (kind === "practice") return "Practice";
  return "Event";
}

function openSlotsLabel(count: number): string {
  if (count === 0) return "No open slots";
  return count === 1 ? "1 open slot" : `${count} open slots`;
}

function MyDutiesSection({
  occurrences,
  viewerPersonId,
}: {
  occurrences: readonly DutyOccurrenceView[];
  viewerPersonId: string;
}): ReactNode {
  const mine = myDuties(occurrences, viewerPersonId);
  return (
    <section aria-labelledby="my-duties-title" className={cn(cardClass, "p-4 sm:p-5")}>
      <h2 className="font-display text-lg font-bold tracking-tight" id="my-duties-title">
        My duties
      </h2>
      {mine.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">
          You hold no upcoming duties. Claim an open slot below to help the team.
        </p>
      ) : (
        <ul aria-label="My duties" className="mt-3 space-y-2">
          {mine.map((duty) => (
            <li key={duty.slotId}>
              <a
                className="group flex items-center gap-3 rounded-xl bg-sun/30 p-2 pr-3 transition-colors hover:bg-sun/45"
                href={`#${occurrenceAnchor(duty.occurrenceId)}`}
              >
                <DateTile
                  className="w-12 py-1"
                  localDate={duty.localDate}
                  tone={duty.cancelled ? "muted" : "default"}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[0.9375rem] font-semibold text-foreground">
                    {duty.label}
                  </span>
                  <span className="mt-0.5 block text-[0.8125rem] leading-5 text-muted-foreground">
                    <span className="tabular-nums">{duty.timeRange}</span> · {duty.title}
                  </span>
                </span>
                {duty.cancelled ? <span className={pillClass("red")}>Cancelled</span> : null}
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-sun-foreground/60 transition-transform group-hover:translate-x-0.5"
                />
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function slotOptionLabel(slot: DutySlotView): string {
  if (slot.assignee === undefined) return `${slot.label} (open)`;
  return `${slot.label} (${slot.assignee.displayName || "a team adult"})`;
}

function defaultAssignSlotId(slots: readonly DutySlotView[]): string | undefined {
  return (slots.find((slot) => slot.assignee === undefined) ?? slots[0])?.id;
}

const coachSummaryClass =
  "-mx-2 inline-flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-semibold text-muted-foreground hover:bg-muted hover:text-foreground group-open:text-foreground";

const coachPanelClass = "group open:basis-full";

function AssignPanel({
  adults,
  controls,
  occurrence,
}: {
  adults: readonly DutyAdultOption[];
  controls: BoardControls;
  occurrence: DutyOccurrenceView;
}): ReactNode {
  const disabled = !controls.interactive || controls.pendingOccurrenceId !== undefined;
  const slotFieldId = `${occurrenceAnchor(occurrence.id)}-assign-slot`;
  const adultFieldId = `${occurrenceAnchor(occurrence.id)}-assign-adult`;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const slotId = data.get("slotId");
    const assigneePersonId = data.get("assigneePersonId");
    if (typeof slotId !== "string" || slotId === "") return;
    if (typeof assigneePersonId !== "string" || assigneePersonId === "") return;
    void controls.run({ kind: "assign", occurrenceId: occurrence.id, slotId, assigneePersonId });
  }

  return (
    <details className={coachPanelClass}>
      <summary className={coachSummaryClass}>
        <UserPlus aria-hidden="true" className="size-4" strokeWidth={2.25} />
        Assign an adult
      </summary>
      <form
        aria-label={`Assign a duty for ${occurrence.title}`}
        className="mt-2 grid gap-3 pb-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
        onSubmit={submit}
      >
        <div>
          <label className={formLabelClass} htmlFor={slotFieldId}>
            Duty
          </label>
          <select
            className={formFieldClass}
            defaultValue={defaultAssignSlotId(occurrence.slots)}
            disabled={disabled}
            id={slotFieldId}
            name="slotId"
          >
            {occurrence.slots.map((slot) => (
              <option key={slot.id} value={slot.id}>
                {slotOptionLabel(slot)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={formLabelClass} htmlFor={adultFieldId}>
            Adult
          </label>
          <select
            className={formFieldClass}
            disabled={disabled}
            id={adultFieldId}
            name="assigneePersonId"
          >
            {adults.map((adult) => (
              <option key={adult.personId} value={adult.personId}>
                {adult.displayName}
              </option>
            ))}
          </select>
        </div>
        <button
          className={buttonClass("secondary", "md", "min-h-10")}
          disabled={disabled}
          type="submit"
        >
          Assign
        </button>
      </form>
    </details>
  );
}

function SlotHolder({
  open,
  mine,
  locked,
  slot,
}: {
  open: boolean;
  mine: boolean;
  locked: boolean;
  slot: DutySlotView;
}): ReactNode {
  if (open) {
    return <span className={pillClass(locked ? "neutral" : "amber")}>Open</span>;
  }
  if (mine) {
    return (
      <span className={pillClass("sun")}>
        <Check aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
        Claimed by you
      </span>
    );
  }
  const name = slot.assignee?.displayName || "a team adult";
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Avatar className="size-6 text-[0.625rem]" name={name} size="sm" />
      <span className="truncate text-sm text-muted-foreground">{`Claimed by ${name}`}</span>
    </span>
  );
}

function SlotRow({
  canManage,
  controls,
  locked,
  occurrenceId,
  slot,
  viewerPersonId,
}: {
  canManage: boolean;
  controls: BoardControls;
  locked: boolean;
  occurrenceId: string;
  slot: DutySlotView;
  viewerPersonId: string;
}): ReactNode {
  const disabled = !controls.interactive || locked || controls.pendingOccurrenceId !== undefined;
  const mine = slot.assignee?.personId === viewerPersonId;
  const open = slot.assignee === undefined;

  return (
    <li
      className={cn(cardInset, "py-3.5", open && !locked && "bg-warning-soft/25")}
      data-slot-state={open ? "open" : mine ? "mine" : "taken"}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[0.9375rem] font-semibold leading-snug text-foreground">
            {slot.label}
          </p>
          {slot.instructions === undefined ? null : (
            <p className="mt-0.5 text-[0.8125rem] leading-5 text-muted-foreground">
              {slot.instructions}
            </p>
          )}
          <div className="mt-2 flex">
            <SlotHolder locked={locked} mine={mine} open={open} slot={slot} />
          </div>
        </div>
        <div className="flex shrink-0 items-center">
          {open ? (
            <button
              className={buttonClass("primary", "sm")}
              disabled={disabled}
              onClick={() => void controls.run({ kind: "claim", occurrenceId, slotId: slot.id })}
              type="button"
            >
              {`Claim ${slot.label}`}
            </button>
          ) : null}
          {mine ? (
            <button
              className={buttonClass("secondary", "sm")}
              disabled={disabled}
              onClick={() => void controls.run({ kind: "release", occurrenceId, slotId: slot.id })}
              type="button"
            >
              Release
            </button>
          ) : null}
          {canManage && !open && !mine ? (
            <button
              className={buttonClass("ghost", "sm", "text-muted-foreground hover:text-foreground")}
              disabled={disabled}
              onClick={() =>
                void controls.run({
                  kind: "assign",
                  occurrenceId,
                  slotId: slot.id,
                  assigneePersonId: null,
                })
              }
              type="button"
            >
              Unassign
            </button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function AddSlotForm({
  controls,
  occurrenceId,
}: {
  controls: BoardControls;
  occurrenceId: string;
}): ReactNode {
  const disabled = !controls.interactive || controls.pendingOccurrenceId !== undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const label = String(data.get("label") ?? "").trim();
    const instructions = String(data.get("instructions") ?? "").trim();
    if (label === "") return;
    const saved = await controls.run({
      kind: "add",
      occurrenceId,
      label,
      ...(instructions === "" ? {} : { instructions }),
    });
    if (saved) form.reset();
  }

  return (
    <details className={coachPanelClass}>
      <summary className={coachSummaryClass}>
        <Plus
          aria-hidden="true"
          className="size-4 transition-transform group-open:rotate-45"
          strokeWidth={2.25}
        />
        Add a duty slot
      </summary>
      <form
        aria-label="Add a duty slot"
        className="mt-2 grid gap-3 pb-2 sm:grid-cols-[1fr_1.6fr_auto] sm:items-end"
        onSubmit={(event) => void submit(event)}
      >
        <label className={formLabelClass}>
          Duty
          <input
            className={formFieldClass}
            disabled={disabled}
            maxLength={120}
            name="label"
            placeholder="Snacks"
            required
            type="text"
          />
        </label>
        <label className={formLabelClass}>
          Instructions (optional)
          <input
            className={formFieldClass}
            disabled={disabled}
            maxLength={2000}
            name="instructions"
            placeholder="Enough for twelve players"
            type="text"
          />
        </label>
        <button
          className={buttonClass("secondary", "md", "min-h-10")}
          disabled={disabled}
          type="submit"
        >
          Add slot
        </button>
      </form>
    </details>
  );
}

function OccurrenceStatus({
  occurrence,
  open,
}: {
  occurrence: DutyOccurrenceView;
  open: number;
}): ReactNode {
  if (occurrence.cancelled) return <span className={pillClass("red")}>Cancelled</span>;
  if (open > 0) return <span className={pillClass("amber")}>{`${open} open`}</span>;
  if (occurrence.slots.length > 0) {
    return (
      <span className={pillClass("green")}>
        <Check aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
        All covered
      </span>
    );
  }
  return null;
}

function OccurrenceCard({
  board,
  controls,
  occurrence,
}: {
  board: DutiesBoardProps;
  controls: BoardControls;
  occurrence: DutyOccurrenceView;
}): ReactNode {
  const notice = controls.notices[occurrence.id];
  const open = occurrence.slots.filter((slot) => slot.assignee === undefined).length;
  const saving = controls.pendingOccurrenceId === occurrence.id;
  const hasFooter = notice !== undefined || saving;
  const coachControls = board.canManage && !occurrence.cancelled;
  const assignable = coachControls && occurrence.slots.length > 0 && board.adults.length > 0;
  return (
    <li
      aria-labelledby={`${occurrenceAnchor(occurrence.id)}-title`}
      className={cn(
        cardClass,
        "scroll-mt-24 overflow-hidden",
        occurrence.cancelled && "bg-card/70",
      )}
      id={occurrenceAnchor(occurrence.id)}
    >
      <div className={cn("flex items-start gap-3 py-4 sm:gap-4 sm:py-5", cardInset)}>
        <DateTile
          localDate={occurrence.localDate}
          tone={occurrence.cancelled ? "muted" : "default"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p
              className={cn(
                "pt-0.5 text-sm font-semibold tabular-nums",
                occurrence.cancelled ? "text-muted-foreground line-through" : "text-foreground",
              )}
            >
              {occurrence.timeRange}
            </p>
            <OccurrenceStatus occurrence={occurrence} open={open} />
          </div>
          <h3
            className="mt-1 break-words text-[1.0625rem] font-semibold leading-snug"
            id={`${occurrenceAnchor(occurrence.id)}-title`}
          >
            {occurrence.title}
          </h3>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            <span className={pillClass(KIND_TONES[occurrence.kind] ?? "neutral")}>
              {kindLabel(occurrence.kind)}
            </span>
            {occurrence.location === undefined ? null : (
              <span className="flex min-w-0 items-start gap-1.5 break-words">
                <MapPin aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                {occurrence.location}
              </span>
            )}
          </div>
        </div>
      </div>
      {occurrence.slots.length === 0 ? (
        <p className={cn("border-t border-border py-3.5 text-sm text-muted-foreground", cardInset)}>
          {occurrence.cancelled
            ? "This event is cancelled, so it needs no duties."
            : board.canManage
              ? "No duty slots yet. Add one below."
              : "No duties are listed for this event yet."}
        </p>
      ) : (
        <ul
          aria-label={`Duties for ${occurrence.title}`}
          className="divide-y divide-border border-t border-border"
        >
          {occurrence.slots.map((slot) => (
            <SlotRow
              canManage={board.canManage}
              controls={controls}
              key={slot.id}
              locked={occurrence.cancelled}
              occurrenceId={occurrence.id}
              slot={slot}
              viewerPersonId={board.viewerPersonId}
            />
          ))}
        </ul>
      )}
      {hasFooter ? (
        <div className={cn("space-y-2 border-t border-border py-3", cardInset)}>
          {notice === undefined ? null : (
            <p
              className={notice.ok ? noticeClass.ok : noticeClass.error}
              role={notice.ok ? "status" : "alert"}
            >
              {notice.message}
            </p>
          )}
          {notice?.stale === true ? (
            <button
              className={buttonClass("secondary", "sm")}
              onClick={controls.reload}
              type="button"
            >
              Reload the list
            </button>
          ) : null}
          {saving ? (
            <p aria-live="polite" className="text-sm text-muted-foreground" role="status">
              Saving…
            </p>
          ) : null}
        </div>
      ) : null}
      {coachControls ? (
        <div
          className={cn(
            "flex flex-wrap items-start gap-x-5 border-t border-border py-2.5",
            cardInset,
          )}
        >
          {assignable ? (
            <AssignPanel adults={board.adults} controls={controls} occurrence={occurrence} />
          ) : null}
          <AddSlotForm controls={controls} occurrenceId={occurrence.id} />
        </div>
      ) : null}
    </li>
  );
}

function BoardView({
  board,
  controls,
}: {
  board: DutiesBoardProps;
  controls: BoardControls;
}): ReactNode {
  const open = openSlotCount(board.occurrences);
  return (
    <div className="space-y-8">
      <MyDutiesSection occurrences={board.occurrences} viewerPersonId={board.viewerPersonId} />
      <section aria-labelledby="upcoming-duties-title">
        <SectionHeading
          id="upcoming-duties-title"
          meta={<span className="tabular-nums">{openSlotsLabel(open)}</span>}
          title="Upcoming events"
        />
        <ol className="mt-4 space-y-3">
          {board.occurrences.map((occurrence) => (
            <OccurrenceCard
              board={board}
              controls={controls}
              key={occurrence.id}
              occurrence={occurrence}
            />
          ))}
        </ol>
      </section>
    </div>
  );
}

export function DutiesBoardShell(props: DutiesBoardProps): ReactNode {
  return <BoardView board={props} controls={staticControls} />;
}

export function DutiesBoard({
  transport = fetchTransport,
  reload = reloadPage,
  ...props
}: DutiesBoardProps & {
  readonly transport?: DutiesTransport;
  readonly reload?: () => void;
}): ReactNode {
  const [occurrences, setOccurrences] = useState<readonly DutyOccurrenceView[]>(props.occurrences);
  const [pendingOccurrenceId, setPendingOccurrenceId] = useState<string | undefined>();
  const [notices, setNotices] = useState<Readonly<Record<string, Notice>>>({});

  async function run(action: DutyAction): Promise<boolean> {
    const occurrence = occurrences.find((candidate) => candidate.id === action.occurrenceId);
    if (occurrence === undefined || pendingOccurrenceId !== undefined) return false;
    setPendingOccurrenceId(action.occurrenceId);
    try {
      const result = await performDutyAction(transport, props.teamId, action, {
        slots: occurrence.slots,
        adults: props.adults,
      });
      const refreshed = result.slots;
      if (refreshed !== undefined) {
        setOccurrences((current) =>
          current.map((candidate) =>
            candidate.id === action.occurrenceId ? { ...candidate, slots: refreshed } : candidate,
          ),
        );
      }
      setNotices((current) => ({
        ...current,
        [action.occurrenceId]: {
          ok: result.ok,
          message: result.message,
          stale: result.stale === true,
        },
      }));
      return result.ok;
    } finally {
      setPendingOccurrenceId(undefined);
    }
  }

  return (
    <BoardView
      board={{ ...props, occurrences }}
      controls={{ interactive: true, pendingOccurrenceId, notices, run, reload }}
    />
  );
}
