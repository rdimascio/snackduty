/**
 * The email PORT shared by invitation delivery, email sign-in links and coach
 * lesson requests. A transport sends one plain-text message; it never logs the
 * message, because the body can carry a live bearer link.
 */

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** The provider's Reply-To header. */
  readonly replyTo?: string;
  /** One key per message; a test transport uses it to refuse a second delivery. */
  readonly idempotencyKey: string;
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

/** Records messages in memory and honors idempotency keys like a real provider. */
export function recordingEmailTransport(): RecordingEmailTransport {
  const messages: EmailMessage[] = [];
  const sentKeys = new Set<string>();

  return {
    messages,
    send(message) {
      if (sentKeys.has(message.idempotencyKey)) return Promise.resolve();
      sentKeys.add(message.idempotencyKey);
      messages.push(message);
      return Promise.resolve();
    },
  };
}
