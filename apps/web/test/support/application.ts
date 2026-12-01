import type { SqlDatabase } from "@lesto/db";
import { openSqlite } from "@lesto/runtime";
import type { LessonRequestDelivery } from "../../app/coach/lesson-requests";
import { buildApp, createApplication } from "../../app/lib/server/composition";
import type { CurrentAfterResponse } from "../../app/lib/server/email-status";
import { identityServices } from "../../app/lib/server/identity";
import { devInviteDeliverer } from "../../app/lib/server/invite-delivery";
import type { InviteDeliverer } from "../../app/lib/server/invite-delivery";
import { aesGcmInvitationPayloadCipher } from "../../app/lib/server/invitation-sends";

// Each suite owns its database; application imports never register globals.
export async function testApplication(
  clock: () => number = Date.now,
  options: {
    readonly wrapSql?: (sql: SqlDatabase) => SqlDatabase;
    readonly inviteDelivery?: InviteDeliverer;
    readonly lessonRequestDelivery?: LessonRequestDelivery;
    readonly currentAfterResponse?: CurrentAfterResponse;
    readonly inlineSendTimeoutMs?: number;
  } = {},
) {
  const { db: opened } = await openSqlite(":memory:");
  const sql = options.wrapSql?.(opened) ?? opened;
  const { db, sessions } = await identityServices(sql, { mode: "development", clock });
  const devInviteDelivery = devInviteDeliverer();
  const { config, services, invitationEmail, lessonRequests } = createApplication({
    sql,
    db,
    sessions,
    mode: "development",
    clock,
    developmentSignIn: true,
    inviteDelivery: options.inviteDelivery ?? devInviteDelivery,
    invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(7)),
    ...(options.lessonRequestDelivery === undefined
      ? {}
      : { lessonRequestDelivery: options.lessonRequestDelivery }),
    ...(options.currentAfterResponse === undefined
      ? {}
      : { currentAfterResponse: options.currentAfterResponse }),
    ...(options.inlineSendTimeoutMs === undefined
      ? {}
      : { inlineSendTimeoutMs: options.inlineSendTimeoutMs }),
  });
  return {
    default: config,
    services,
    devInviteDelivery,
    buildApp,
    invitationEmail,
    lessonRequests,
  };
}
