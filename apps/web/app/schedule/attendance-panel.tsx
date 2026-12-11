import type { ReactNode } from "react";
import { useState } from "react";

import { Check, CircleHelp, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { Avatar } from "../components/ui/avatar";
import { SectionHeading } from "../components/ui/page-header";
import { cardClass, noticeClass } from "../components/ui/styles";
import { cn } from "../lib/utils";
import { ATTENDANCE_CHOICES, attendanceLabel, countsSummary } from "./format";
import type { AttendanceStatus } from "./format";
import { recordAttendance } from "./schedule-actions";
import type { ApiSender, AttendanceView } from "./schedule-actions";

export type AttendancePanelProps = {
  readonly teamId: string;
  readonly occurrenceId: string;
  readonly cancelled: boolean;
  readonly canManage: boolean;
  readonly attendance: AttendanceView;
};

interface SummaryGroup {
  readonly label: string;
  readonly status: AttendanceStatus | undefined;
  readonly names: readonly string[];
}

export function attendanceSummary(attendance: AttendanceView): SummaryGroup[] {
  const statusById = new Map<string, { name: string; status: AttendanceStatus | undefined }>();
  for (const option of attendance.responseOptions) {
    statusById.set(option.participantId, { name: option.displayName, status: option.status });
  }
  for (const entry of attendance.entries) {
    statusById.set(entry.participantId, { name: entry.displayName, status: entry.status });
  }
  const people = [...statusById.values()];
  const named = (status: AttendanceStatus | undefined) =>
    people
      .filter((person) => person.status === status)
      .map((person) => person.name)
      .sort((left, right) => left.localeCompare(right));
  return [
    ...ATTENDANCE_CHOICES.map((choice) => ({
      label: choice.label,
      status: choice.value,
      names: named(choice.value),
    })),
    { label: "No response", status: undefined, names: named(undefined) },
  ];
}

const CHOICE_ICONS: Record<AttendanceStatus, LucideIcon> = {
  yes: Check,
  maybe: CircleHelp,
  no: X,
};

const CHOICE_SELECTED: Record<AttendanceStatus, string> = {
  yes: "aria-pressed:bg-success-soft aria-pressed:text-success aria-pressed:ring-success/30",
  maybe: "aria-pressed:bg-warning-soft aria-pressed:text-warning aria-pressed:ring-warning/30",
  no: "aria-pressed:bg-danger-soft aria-pressed:text-danger aria-pressed:ring-danger/30",
};

const STATUS_TEXT: Record<AttendanceStatus, string> = {
  yes: "text-success",
  maybe: "text-warning",
  no: "text-danger",
};

const NO_RESPONSE_TILE = "bg-secondary text-secondary-foreground";

const STATUS_TILE: Record<AttendanceStatus, string> = {
  yes: "bg-success-soft text-success",
  maybe: "bg-warning-soft text-warning",
  no: "bg-danger-soft text-danger",
};

function statusTextClass(status: AttendanceStatus | undefined): string {
  return status === undefined ? "text-muted-foreground" : STATUS_TEXT[status];
}

function CoachSummary({ attendance }: { attendance: AttendanceView }): ReactNode {
  return (
    <section aria-labelledby="attendance-summary-title">
      <SectionHeading id="attendance-summary-title" title="Attendance summary" />
      <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
        {attendanceSummary(attendance).map((group) => (
          <div
            className={cn(
              "rounded-2xl p-3.5 sm:p-4",
              group.status === undefined ? NO_RESPONSE_TILE : STATUS_TILE[group.status],
            )}
            key={group.label}
          >
            <dt className="text-[0.8125rem] font-semibold">
              <span
                aria-hidden="true"
                className="mb-1.5 block font-display text-[1.75rem] font-bold leading-none tabular-nums"
              >
                {group.names.length}
              </span>
              {group.label} <span className="sr-only">({group.names.length})</span>
            </dt>
            <dd
              className={cn(
                "mt-1 text-[0.8125rem] leading-5",
                group.names.length === 0 ? "opacity-70" : "text-foreground/80",
              )}
            >
              {group.names.length === 0 ? "Nobody" : group.names.join(", ")}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function RsvpChoices({
  name,
  status,
  disabled,
  onChoose,
}: {
  name: string;
  status: AttendanceStatus | undefined;
  disabled: boolean;
  onChoose: (status: AttendanceStatus) => void;
}): ReactNode {
  return (
    <div
      aria-label={`RSVP for ${name}`}
      className="grid w-full grid-cols-3 gap-1 rounded-xl bg-muted p-1 sm:w-auto sm:min-w-[20rem]"
      role="group"
    >
      {ATTENDANCE_CHOICES.map((choice) => {
        const Icon = CHOICE_ICONS[choice.value];
        return (
          <button
            aria-pressed={status === choice.value}
            className={cn(
              "inline-flex min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-sm font-semibold text-muted-foreground ring-inset transition-[background-color,color,box-shadow] hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:bg-transparent aria-pressed:shadow-[0_1px_2px_oklch(0.22_0.018_255/10%)] aria-pressed:ring-1",
              CHOICE_SELECTED[choice.value],
            )}
            disabled={disabled}
            key={choice.value}
            onClick={() => onChoose(choice.value)}
            type="button"
          >
            <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={2.25} />
            {choice.label}
          </button>
        );
      })}
    </div>
  );
}

export function AttendancePanel({
  teamId,
  occurrenceId,
  cancelled,
  canManage,
  attendance: initial,
  send,
}: AttendancePanelProps & { readonly send?: ApiSender }): ReactNode {
  const [attendance, setAttendance] = useState<AttendanceView>(initial);
  const [pending, setPending] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | undefined>();

  async function choose(participantId: string, displayName: string, status: AttendanceStatus) {
    setPending(participantId);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const result = await recordAttendance(teamId, occurrenceId, participantId, status, send);
      if (result.ok) {
        setAttendance(result.value);
        setNotice(`Saved: ${displayName} is ${attendanceLabel(status).toLowerCase()}.`);
      } else {
        setFailure(result.message);
      }
    } finally {
      setPending(undefined);
    }
  }

  return (
    <div className="space-y-8">
      {canManage ? <CoachSummary attendance={attendance} /> : null}
      <section aria-labelledby="rsvp-title">
        <SectionHeading
          className="flex-wrap gap-y-0.5"
          id="rsvp-title"
          meta={<span className="tabular-nums">{countsSummary(attendance.counts)}</span>}
          title={canManage ? "Take attendance" : "RSVP for your players"}
        />
        <div className={cn(cardClass, "mt-3 px-4 sm:px-5")}>
          {attendance.responseOptions.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground sm:py-5">
              No RSVP choices are available for this account. A guardian answers for their own
              players.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {attendance.responseOptions.map((option) => (
                <li
                  className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  key={option.participantId}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={option.displayName} />
                    <p className="min-w-0">
                      <span className="block truncate text-[0.9375rem] font-semibold">
                        {option.displayName}
                      </span>
                      <span
                        className={cn(
                          "block text-[0.8125rem] font-medium",
                          statusTextClass(option.status),
                        )}
                      >
                        {attendanceLabel(option.status)}
                      </span>
                    </p>
                  </div>
                  <RsvpChoices
                    disabled={cancelled || pending !== undefined}
                    name={option.displayName}
                    onChoose={(status) =>
                      void choose(option.participantId, option.displayName, status)
                    }
                    status={option.status}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="mt-3 space-y-2 empty:hidden">
          {cancelled ? (
            <p className="text-sm text-muted-foreground">
              Cancelled events cannot accept RSVP changes.
            </p>
          ) : null}
          {pending === undefined ? null : (
            <p className="text-sm text-muted-foreground" role="status">
              Saving…
            </p>
          )}
          {notice === undefined ? null : (
            <p className={noticeClass.ok} role="status">
              {notice}
            </p>
          )}
          {failure === undefined ? null : (
            <p className={noticeClass.error} role="alert">
              {failure}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
