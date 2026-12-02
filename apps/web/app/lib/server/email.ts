/**
 * The email PORT shared by invitation delivery, email sign-in links and coach
 * lesson requests. A transport sends one plain-text message; it never logs the
 * message, because the body can carry a live bearer link.
 */

/** Recipients the Cloudflare `send_email` binding accepts in one message. */
export const MAX_RECIPIENTS_PER_EMAIL = 50;

export interface EmailMessage {
  /** One address, or every address of one person, sent as one message. */
  readonly to: string | readonly string[];
  readonly subject: string;
  readonly text: string;
  /** The provider's Reply-To header. */
  readonly replyTo?: string;
}

export interface EmailTransport {
  send(message: EmailMessage): Promise<void>;
}

/** A send no retry can fix inside this message (bad address, no verified recipient). */
export class PermanentEmailError extends Error {
  readonly code = "EMAIL_PERMANENT_FAILURE";
}

export interface RecordingEmailTransport extends EmailTransport {
  /** Every message sent, in order — inspectable by tests and dev tooling. */
  readonly messages: readonly EmailMessage[];
}

/** Records every message in memory, like a provider with no duplicate check. */
export function recordingEmailTransport(): RecordingEmailTransport {
  const messages: EmailMessage[] = [];

  return {
    messages,
    send(message) {
      messages.push(message);
      return Promise.resolve();
    },
  };
}
