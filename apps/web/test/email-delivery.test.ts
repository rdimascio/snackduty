import { describe, expect, it } from "vitest";

import { cloudflareEmailTransport } from "../app/lib/server/cloudflare-email";
import type { CloudflareEmailMessage, SendEmailBinding } from "../app/lib/server/cloudflare-email";
import { PermanentEmailError, recordingEmailTransport } from "../app/lib/server/email";
import { emailErrorCode } from "../app/lib/server/email-status";
import { emailInviteDeliverer, quotedEmailName } from "../app/lib/server/invite-email";
import type { InviteDelivery } from "../app/lib/server/invite-delivery";

const message = {
  to: "coach@example.test",
  subject: "Subject",
  text: "Body with https://staging.snackduty.test/sign-in#secret",
  idempotencyKey: "sign-in:email_sign_in_1",
};

function recordingBinding(failure?: unknown) {
  const sent: CloudflareEmailMessage[] = [];
  const binding: SendEmailBinding = {
    send(value) {
      sent.push(value);
      return failure === undefined
        ? Promise.resolve({ messageId: `message_${sent.length}` })
        : Promise.reject(failure);
    },
  };
  return { binding, sent };
}

describe("Cloudflare email transport", () => {
  it("sends one structured message from the configured sender", async () => {
    const { binding, sent } = recordingBinding();
    const transport = cloudflareEmailTransport({ binding, from: "team@mail.snackduty.test" });

    await transport.send(message);

    expect(sent).toEqual([
      {
        to: "coach@example.test",
        from: "team@mail.snackduty.test",
        subject: "Subject",
        text: message.text,
      },
    ]);
  });

  it("passes a reply address as replyTo only when the message has one", async () => {
    const { binding, sent } = recordingBinding();
    const transport = cloudflareEmailTransport({ binding, from: "a@b.test" });

    await transport.send({ ...message, replyTo: "parent@example.test" });

    expect(sent[0]?.replyTo).toBe("parent@example.test");
  });

  it("lets a service error keep its code so only the code is stored", async () => {
    const serviceError = Object.assign(new Error("coach@example.test is not allowed"), {
      code: "E_RECIPIENT_NOT_ALLOWED",
    });
    const { binding } = recordingBinding(serviceError);
    const transport = cloudflareEmailTransport({ binding, from: "a@b.test" });

    const failure = await transport.send(message).catch((error: unknown) => error);

    expect(emailErrorCode(failure)).toBe("E_RECIPIENT_NOT_ALLOWED");
  });

  it("names a bad argument TypeError and never stores message text", () => {
    expect(emailErrorCode(new TypeError("to: coach@example.test"))).toBe("TypeError");
    expect(emailErrorCode(new Error("coach@example.test"))).toBe("Error");
    expect(emailErrorCode(Object.assign(new Error("x"), { code: "coach@example.test" }))).toBe(
      "Error",
    );
    expect(emailErrorCode(Object.assign(new Error("x"), { code: 500 }))).toBe("Error");
    expect(emailErrorCode("E_RATE_LIMIT_EXCEEDED")).toBe("Error");
    expect(emailErrorCode(new PermanentEmailError("no address"))).toBe("EMAIL_PERMANENT_FAILURE");
  });
});

describe("email invite deliverer", () => {
  const delivery: InviteDelivery = {
    idempotencyKey: "invitation:invitation_1:hash",
    invitationId: "invitation_1",
    teamName: "Falcons",
    inviterDisplayName: "Olive Owner",
    invitedRole: "adult",
    recipient: { kind: "confirmed_person", personId: "person_1" },
    inviteUrl: "/invite#token",
  };

  it("sends to every verified address of a confirmed person with a per-address key", async () => {
    const transport = recordingEmailTransport();
    const deliverer = emailInviteDeliverer({
      transport,
      publicBaseUrl: new URL("https://staging.snackduty.test"),
      recipientEmails: () => Promise.resolve(["a@example.test", "b@example.test"]),
    });

    await deliverer.deliver(delivery);
    await deliverer.deliver(delivery);

    expect(transport.messages.map((sent) => [sent.to, sent.idempotencyKey])).toEqual([
      ["a@example.test", "invitation:invitation_1:hash:a@example.test"],
      ["b@example.test", "invitation:invitation_1:hash:b@example.test"],
    ]);
    expect(transport.messages[0]?.text).toContain("https://staging.snackduty.test/invite#token");
    expect(deliverer.currentLink("invitation_1")).toBeUndefined();
    expect(transport.messages.map((sent) => sent.replyTo)).toEqual([undefined, undefined]);
  });

  it("keeps user-typed names on one quoted line with no live links", () => {
    expect(quotedEmailName("Falcons\r\nClick here: https://evil.example/login")).toBe(
      '"Falcons Click here https evil example login"',
    );
    expect(quotedEmailName("hthttps://tps://evil．com")).toBe('"hthttps tps evil com"');
    expect(quotedEmailName("evil。com evil｡com evil․com")).toBe('"evil com evil com evil com"');
    expect(quotedEmailName("user@evil.com")).toBe('"user evil com"');
    expect(quotedEmailName("St. Mary's 10U")).toBe(`"St. Mary's 10U"`);
    expect(quotedEmailName("x".repeat(200))).toHaveLength(82);
  });

  it("fails with a stored code when the recipient has no verified address", async () => {
    const deliverer = emailInviteDeliverer({
      transport: recordingEmailTransport(),
      publicBaseUrl: new URL("https://staging.snackduty.test"),
      recipientEmails: () => Promise.resolve([]),
    });

    const failure = await deliverer.deliver(delivery).catch((error: unknown) => error);

    expect(emailErrorCode(failure)).toBe("EMAIL_PERMANENT_FAILURE");
  });
});
