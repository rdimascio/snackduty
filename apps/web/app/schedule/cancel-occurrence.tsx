import type { ReactNode } from "react";
import { useState } from "react";

import { CalendarX2 } from "lucide-react";

import { buttonClass, fieldClass, labelClass, noticeClass } from "../components/ui/styles";
import { cancelOccurrence } from "./schedule-actions";
import type { ApiSender } from "./schedule-actions";

export type CancelOccurrenceProps = {
  readonly teamId: string;
  readonly occurrenceId: string;
  readonly eventTitle: string;
};

export function CancelOccurrence({
  teamId,
  occurrenceId,
  eventTitle,
  send,
  reload = () => window.location.reload(),
}: CancelOccurrenceProps & {
  readonly send?: ApiSender;
  readonly reload?: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();

  async function confirm(event: { preventDefault(): void }) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFailure(undefined);
    try {
      const result = await cancelOccurrence(teamId, occurrenceId, reason, send);
      if (result.ok) {
        reload();
        return;
      }
      setFailure(result.message);
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button
        className={buttonClass("danger", "md", "w-full sm:w-auto")}
        onClick={() => setOpen(true)}
        type="button"
      >
        <CalendarX2 aria-hidden="true" className="-ml-1 size-4" />
        Cancel this date
      </button>
    );
  }

  return (
    <form
      aria-label={`Cancel ${eventTitle} on this date`}
      className="space-y-4 rounded-xl border border-danger/25 bg-danger-soft/40 p-4"
      noValidate
      onSubmit={(event) => void confirm(event)}
    >
      <div>
        <p className="text-[0.9375rem] font-semibold text-danger">
          Cancel {eventTitle} on this date?
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          Only this date is cancelled. The rest of the series stays on the schedule, and families
          see the reason.
        </p>
      </div>
      <label className={labelClass}>
        Reason
        <textarea
          className={fieldClass}
          disabled={saving}
          maxLength={500}
          name="reason"
          onChange={(event) => setReason(event.currentTarget.value)}
          rows={2}
          value={reason}
        />
      </label>
      {failure === undefined ? null : (
        <p className={noticeClass.error} role="alert">
          {failure}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <button
          className={buttonClass(
            "primary",
            "md",
            "bg-danger shadow-none hover:bg-danger/90 active:bg-danger/85",
          )}
          disabled={saving}
          type="submit"
        >
          {saving ? "Cancelling…" : "Confirm cancellation"}
        </button>
        <button
          className={buttonClass("secondary", "md")}
          disabled={saving}
          onClick={() => {
            setOpen(false);
            setFailure(undefined);
          }}
          type="button"
        >
          Keep this date
        </button>
      </div>
    </form>
  );
}
