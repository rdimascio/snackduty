import { emailRetryReport } from "./email-status";
import type { EmailRetryReport } from "./email-status";

interface PendingEmailRetry {
  retryPendingEmail(nowMs?: number): Promise<EmailRetryReport>;
}

export interface PendingEmailSenders {
  readonly lessonRequests: PendingEmailRetry;
  readonly invitationEmail: PendingEmailRetry | undefined;
}

export interface ScheduledEmailReport {
  readonly lessonRequests: EmailRetryReport;
  readonly invitations: EmailRetryReport;
}

/** One Cron Trigger run: retries every due pending email once. */
export async function retryPendingEmail(
  senders: PendingEmailSenders,
  nowMs: number,
): Promise<ScheduledEmailReport> {
  const lessonRequests = await senders.lessonRequests.retryPendingEmail(nowMs);
  const invitations =
    senders.invitationEmail === undefined
      ? emailRetryReport([])
      : await senders.invitationEmail.retryPendingEmail(nowMs);
  return { lessonRequests, invitations };
}
