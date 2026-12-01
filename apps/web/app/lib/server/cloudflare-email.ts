import type { EmailTransport } from "./email";

/** The structured message the Cloudflare `send_email` binding accepts. */
export interface CloudflareEmailMessage {
  readonly to: string | readonly string[];
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly replyTo?: string;
}

/** The `send_email` Worker binding (`env.EMAIL`), narrowed to the call this app makes. */
export interface SendEmailBinding {
  send(message: CloudflareEmailMessage): Promise<{ readonly messageId: string }>;
}

export interface CloudflareEmailOptions {
  readonly binding: SendEmailBinding;
  /** A sender on a domain onboarded to Cloudflare Email Service. */
  readonly from: string;
}

/**
 * Sends through the Cloudflare Email Service binding. A service error carries
 * its `code` (`E_RATE_LIMIT_EXCEEDED`, ...) and a bad argument is a plain
 * `TypeError`; both pass through unchanged so the caller stores only the code.
 */
export function cloudflareEmailTransport(options: CloudflareEmailOptions): EmailTransport {
  return {
    async send(message) {
      await options.binding.send({
        to: message.to,
        from: options.from,
        subject: message.subject,
        text: message.text,
        ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
      });
    },
  };
}
