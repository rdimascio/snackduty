import type { ReactNode } from "react";
import { useRef, useState } from "react";

import { Globe2, Info } from "lucide-react";

import {
  buttonClass,
  cardClass,
  fieldClass,
  hintClass,
  labelClass,
  noticeClass,
} from "../components/ui/styles";
import { cn } from "../lib/utils";
import { EVENT_KINDS, WEEKDAYS, weekdayOfDate } from "./format";
import type { EventKind, Weekday } from "./format";
import { buildEventInput, createEvent, updateSeries, withTimesChanged } from "./schedule-actions";
import type { ApiSender, EventFormField, EventFormValues } from "./schedule-actions";

export type EventFormProps = {
  readonly mode: "create" | "edit";
  readonly teamId: string;
  readonly seasonId: string;
  readonly seriesId?: string;
  readonly timeZone: string;
  readonly initial: EventFormValues;
  readonly cancelHref: string;
  readonly doneHref: string;
  readonly detailHrefPrefix: string;
};

const inputClass = cn(
  fieldClass,
  "aria-invalid:border-danger aria-invalid:focus-visible:ring-danger/25",
);
const sectionClass = "border-t border-border px-4 py-5 first:border-t-0 sm:px-6 sm:py-6";
const fieldsetClass = "min-w-0 space-y-4";
const legendClass = "font-display text-lg font-bold tracking-tight";
const optionalClass = "font-normal text-muted-foreground";
const checkboxRowClass =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-input bg-card px-3.5 text-sm font-medium text-foreground has-checked:border-primary/40 has-checked:bg-accent/60 has-focus-visible:ring-3 has-focus-visible:ring-ring/40 has-disabled:cursor-not-allowed has-disabled:opacity-70";
const checkboxClass = "size-4.5 shrink-0 accent-primary";

function FieldError({ id, message }: { id: string; message: string | undefined }): ReactNode {
  if (message === undefined) return null;
  return (
    <p className="mt-1.5 text-sm font-medium text-danger" id={id}>
      {message}
    </p>
  );
}

function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

export function EventForm({
  mode,
  teamId,
  seasonId,
  seriesId,
  timeZone,
  initial,
  cancelHref,
  doneHref,
  detailHrefPrefix,
  send,
  navigate = (href: string) => window.location.assign(href),
}: EventFormProps & {
  readonly send?: ApiSender;
  readonly navigate?: (href: string) => void;
}): ReactNode {
  const [values, setValues] = useState<EventFormValues>(initial);
  const [errors, setErrors] = useState<Partial<Record<EventFormField, string>>>({});
  const [failure, setFailure] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const lastAttempt = useRef<{ key: string; requestId: string } | undefined>(undefined);

  function update<K extends keyof EventFormValues>(key: K, value: EventFormValues[K]) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  function updateTime<K extends "startTime" | "endTime" | "endsNextDay">(
    key: K,
    value: EventFormValues[K],
  ) {
    setValues((current) => ({ ...withTimesChanged(current), [key]: value }));
  }

  function setRepeat(repeat: "none" | "weekly") {
    setValues((current) => ({
      ...current,
      repeat,
      weekdays:
        repeat === "weekly" && current.weekdays.length === 0 && current.date !== ""
          ? [weekdayOfDate(current.date)]
          : current.weekdays,
    }));
  }

  function toggleWeekday(day: Weekday, checked: boolean) {
    setValues((current) => ({
      ...current,
      weekdays: checked
        ? WEEKDAYS.map((entry) => entry.value).filter(
            (value) => value === day || current.weekdays.includes(value),
          )
        : current.weekdays.filter((value) => value !== day),
    }));
  }

  async function submit(event: { preventDefault(): void }) {
    event.preventDefault();
    if (saving) return;
    const built = buildEventInput(values, timeZone, mode);
    if (!built.ok) {
      setErrors(built.errors);
      setFailure("Fix the highlighted fields, then save again.");
      return;
    }
    setErrors({});
    setFailure(undefined);
    setSaving(true);
    try {
      if (mode === "edit" && seriesId !== undefined) {
        const { snackDuty: _snack, ...seriesInput } = built.input;
        const result = await updateSeries(teamId, seriesId, seriesInput, send);
        if (result.ok) {
          navigate(doneHref);
          return;
        }
        setFailure(result.message);
        return;
      }
      const key = JSON.stringify(built.input);
      const requestId =
        lastAttempt.current?.key === key ? lastAttempt.current.requestId : newRequestId();
      lastAttempt.current = { key, requestId };
      const result = await createEvent(teamId, seasonId, built.input, requestId, send);
      if (result.ok) {
        navigate(
          result.value.firstOccurrenceId === undefined
            ? doneHref
            : `${detailHrefPrefix}${encodeURIComponent(result.value.firstOccurrenceId)}?team=${encodeURIComponent(teamId)}`,
        );
        return;
      }
      setFailure(result.message);
    } finally {
      setSaving(false);
    }
  }

  const weekly = values.repeat === "weekly";
  const invalid = (name: EventFormField) => (errors[name] === undefined ? undefined : true);
  const describedBy = (name: EventFormField) =>
    errors[name] === undefined ? undefined : `event-${name}-error`;

  return (
    <form
      aria-label={mode === "create" ? "Create event" : "Edit event series"}
      className={cn(cardClass, "overflow-hidden")}
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className={sectionClass}>
        <fieldset className={fieldsetClass} disabled={saving}>
          <legend className={legendClass}>Event</legend>
          <div>
            <label className={labelClass}>
              Title
              <input
                aria-describedby={describedBy("title")}
                aria-invalid={invalid("title")}
                autoComplete="off"
                className={inputClass}
                maxLength={200}
                name="title"
                onChange={(event) => update("title", event.currentTarget.value)}
                required
                type="text"
                value={values.title}
              />
            </label>
            <FieldError id="event-title-error" message={errors.title} />
          </div>
          <div className="grid gap-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
            <label className={labelClass}>
              Type
              <select
                className={inputClass}
                name="kind"
                onChange={(event) => update("kind", event.currentTarget.value as EventKind)}
                value={values.kind}
              >
                {EVENT_KINDS.map((kind) => (
                  <option key={kind.value} value={kind.value}>
                    {kind.label}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <label className={labelClass}>
                Location <span className={optionalClass}>(optional)</span>
                <input
                  aria-describedby={describedBy("location")}
                  aria-invalid={invalid("location")}
                  className={inputClass}
                  maxLength={200}
                  name="location"
                  onChange={(event) => update("location", event.currentTarget.value)}
                  type="text"
                  value={values.location}
                />
              </label>
              <FieldError id="event-location-error" message={errors.location} />
            </div>
          </div>
          <div>
            <label className={labelClass}>
              Notes <span className={optionalClass}>(optional)</span>
              <textarea
                aria-describedby={describedBy("notes")}
                aria-invalid={invalid("notes")}
                className={inputClass}
                maxLength={2_000}
                name="notes"
                onChange={(event) => update("notes", event.currentTarget.value)}
                rows={3}
                value={values.notes}
              />
            </label>
            <FieldError id="event-notes-error" message={errors.notes} />
          </div>
        </fieldset>
      </div>

      <div className={sectionClass}>
        <fieldset className={fieldsetClass} disabled={saving}>
          <legend className={legendClass}>When</legend>
          <p className="flex items-start gap-1.5 text-sm text-muted-foreground">
            <Globe2 aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>Times are in the team time zone, {timeZone}.</span>
          </p>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <label className={cn(labelClass, "col-span-2 sm:col-span-1")}>
              {weekly ? "First date" : "Date"}
              <input
                aria-describedby={describedBy("date")}
                aria-invalid={invalid("date")}
                className={cn(inputClass, "tabular-nums")}
                name="date"
                onChange={(event) => update("date", event.currentTarget.value)}
                required
                type="date"
                value={values.date}
              />
            </label>
            <label className={labelClass}>
              Starts
              <input
                className={cn(inputClass, "tabular-nums")}
                name="startTime"
                onChange={(event) => updateTime("startTime", event.currentTarget.value)}
                required
                step={300}
                type="time"
                value={values.startTime}
              />
            </label>
            <label className={labelClass}>
              Ends
              <input
                aria-describedby={describedBy("endTime")}
                aria-invalid={invalid("endTime")}
                className={cn(inputClass, "tabular-nums")}
                name="endTime"
                onChange={(event) => updateTime("endTime", event.currentTarget.value)}
                required
                step={300}
                type="time"
                value={values.endTime}
              />
            </label>
          </div>
          <FieldError id="event-date-error" message={errors.date} />
          <FieldError id="event-endTime-error" message={errors.endTime} />
          <label className={cn(checkboxRowClass, "sm:w-fit")}>
            <input
              checked={values.endsNextDay}
              className={checkboxClass}
              name="endsNextDay"
              onChange={(event) => updateTime("endsNextDay", event.currentTarget.checked)}
              type="checkbox"
            />
            Ends the next day
          </label>
          <label className={cn(labelClass, "sm:max-w-xs")}>
            Repeat
            <select
              className={inputClass}
              name="repeat"
              onChange={(event) =>
                setRepeat(event.currentTarget.value === "weekly" ? "weekly" : "none")
              }
              value={values.repeat}
            >
              <option value="none">Does not repeat</option>
              <option value="weekly">Weekly</option>
            </select>
          </label>
          {weekly ? (
            <div className="space-y-4 rounded-xl bg-muted/60 p-3.5 sm:p-4">
              <fieldset aria-describedby={describedBy("weekdays")} className="min-w-0">
                <legend className={labelClass}>Repeat on</legend>
                <div className="mt-2 grid grid-cols-7 gap-1.5 sm:flex sm:flex-wrap sm:gap-2">
                  {WEEKDAYS.map((day) => (
                    <label
                      className="inline-flex min-h-11 cursor-pointer select-none items-center justify-center rounded-xl border border-input bg-card text-sm font-semibold text-foreground transition-colors hover:bg-muted has-checked:border-primary has-checked:bg-primary has-checked:text-primary-foreground has-focus-visible:ring-3 has-focus-visible:ring-ring/40 sm:min-w-14 sm:px-3"
                      key={day.value}
                    >
                      <input
                        checked={values.weekdays.includes(day.value)}
                        className="sr-only"
                        name="weekdays"
                        onChange={(event) => toggleWeekday(day.value, event.currentTarget.checked)}
                        type="checkbox"
                        value={day.value}
                      />
                      <span aria-hidden="true">{day.short}</span>
                      <span className="sr-only">{day.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <FieldError id="event-weekdays-error" message={errors.weekdays} />
              <div className="sm:max-w-xs">
                <label className={labelClass}>
                  Last date
                  <input
                    aria-describedby={describedBy("untilDate")}
                    aria-invalid={invalid("untilDate")}
                    className={cn(inputClass, "tabular-nums")}
                    name="untilDate"
                    onChange={(event) => update("untilDate", event.currentTarget.value)}
                    required
                    type="date"
                    value={values.untilDate}
                  />
                </label>
                <FieldError id="event-untilDate-error" message={errors.untilDate} />
              </div>
            </div>
          ) : null}
          {mode === "edit" ? (
            <p className="flex items-start gap-2 rounded-xl bg-muted/60 px-3.5 py-3 text-sm leading-6 text-muted-foreground">
              <Info aria-hidden="true" className="mt-1 size-4 shrink-0" />
              <span>
                Changes apply to every date in this series. A future date you remove is cancelled,
                not deleted. Past dates stay as they were.
              </span>
            </p>
          ) : null}
        </fieldset>
      </div>

      {mode === "create" ? (
        <div className={sectionClass}>
          <fieldset className={fieldsetClass} disabled={saving}>
            <legend className={legendClass}>Snack duty</legend>
            {weekly ? (
              <p className="text-sm text-muted-foreground">
                Snack duty can be added to a one-time event only. Families claim it on the Duties
                page.
              </p>
            ) : (
              <>
                <div>
                  <label className={checkboxRowClass}>
                    <input
                      aria-describedby="event-snack-duty-hint"
                      checked={values.snackDuty}
                      className={checkboxClass}
                      name="snackDuty"
                      onChange={(event) => update("snackDuty", event.currentTarget.checked)}
                      type="checkbox"
                    />
                    Add a snack duty for families to claim
                  </label>
                  <p className={hintClass} id="event-snack-duty-hint">
                    Families claim it on the Duties page.
                  </p>
                </div>
                {values.snackDuty ? (
                  <div className="grid gap-4">
                    <div className="sm:max-w-sm">
                      <label className={labelClass}>
                        Duty name
                        <input
                          aria-describedby={describedBy("snackLabel")}
                          aria-invalid={invalid("snackLabel")}
                          className={inputClass}
                          maxLength={120}
                          name="snackLabel"
                          onChange={(event) => update("snackLabel", event.currentTarget.value)}
                          type="text"
                          value={values.snackLabel}
                        />
                      </label>
                      <FieldError id="event-snackLabel-error" message={errors.snackLabel} />
                    </div>
                    <div>
                      <label className={labelClass}>
                        Instructions <span className={optionalClass}>(optional)</span>
                        <textarea
                          aria-describedby={describedBy("snackInstructions")}
                          aria-invalid={invalid("snackInstructions")}
                          className={inputClass}
                          maxLength={2_000}
                          name="snackInstructions"
                          onChange={(event) =>
                            update("snackInstructions", event.currentTarget.value)
                          }
                          rows={2}
                          value={values.snackInstructions}
                        />
                      </label>
                      <FieldError
                        id="event-snackInstructions-error"
                        message={errors.snackInstructions}
                      />
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </fieldset>
        </div>
      ) : null}

      <div className="space-y-3 border-t border-border bg-muted/40 px-4 py-4 sm:px-6">
        {failure === undefined ? null : (
          <p className={noticeClass.error} role="alert">
            {failure}
          </p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end sm:gap-3">
          <a className={buttonClass("ghost", "md")} href={cancelHref}>
            Cancel
          </a>
          <button
            className={buttonClass("primary", "md", "sm:min-w-36")}
            disabled={saving}
            type="submit"
          >
            {saving ? "Saving…" : mode === "create" ? "Create event" : "Save series"}
          </button>
        </div>
      </div>
    </form>
  );
}
