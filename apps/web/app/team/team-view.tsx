import type { ReactNode } from "react";

import { Mail } from "lucide-react";

import { Avatar } from "../components/ui/avatar";
import { cardClass, pillClass } from "../components/ui/styles";
import type { PillTone } from "../components/ui/styles";
import { cn } from "../lib/utils";
import type { InvitationView } from "./team-actions";

export interface MemberView {
  readonly personId: string;
  readonly displayName: string;
  readonly role: "owner" | "coach" | "adult";
  readonly creator: boolean;
}

export const primaryButtonClassName =
  "inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60";

export const inputClassName =
  "mt-1 block min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground";

export const labelClassName = "block text-sm font-semibold";

export function roleLabel(role: string): string {
  if (role === "owner") return "Owner";
  if (role === "coach") return "Co-coach";
  return "Adult member";
}

const ROLE_TONES: Record<string, PillTone> = { owner: "green", coach: "neutral" };

export function rolePillTone(role: string): PillTone {
  return ROLE_TONES[role] ?? "outline";
}

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function formatDate(isoDate: string): string {
  const parsed = new Date(isoDate.length === 10 ? `${isoDate}T00:00:00Z` : isoDate);
  return Number.isNaN(parsed.getTime()) ? isoDate : dateFormat.format(parsed);
}

export const rowClass = "px-4 py-3.5 sm:px-5";

export function SectionCard({
  title,
  description,
  children,
  id,
}: {
  title: string;
  description?: string | undefined;
  children: ReactNode;
  id: string;
}): ReactNode {
  return (
    <section aria-labelledby={id}>
      <h2 className="font-display text-lg font-bold tracking-tight" id={id}>
        {title}
      </h2>
      {description === undefined ? null : (
        <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">{description}</p>
      )}
      <div className="mt-4">{children}</div>
    </section>
  );
}

export function RoleBadge({ role }: { role: string }): ReactNode {
  return <span className={pillClass(rolePillTone(role))}>{roleLabel(role)}</span>;
}

export function MemberRow({
  member,
  viewerPersonId,
  action,
}: {
  member: MemberView;
  viewerPersonId: string | undefined;
  action?: ReactNode;
}): ReactNode {
  return (
    <li className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", rowClass)}>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Avatar name={member.displayName} />
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="break-words text-[0.9375rem] font-semibold">
            {member.displayName}
            {member.personId === viewerPersonId ? (
              <span className="font-normal text-muted-foreground"> (you)</span>
            ) : null}
          </p>
          <RoleBadge role={member.role} />
        </div>
      </div>
      {action === undefined ? null : <div className="w-full pl-12 sm:w-auto sm:pl-0">{action}</div>}
    </li>
  );
}

export function MemberList({
  members,
  viewerPersonId,
}: {
  members: readonly MemberView[];
  viewerPersonId?: string;
}): ReactNode {
  if (members.length === 0) {
    return (
      <p className={cn(cardClass, "p-4 text-sm text-muted-foreground sm:p-5")}>
        No adults are on this team yet.
      </p>
    );
  }
  return (
    <ul aria-label="Adult members" className={cn(cardClass, "divide-y divide-border")}>
      {members.map((member) => (
        <MemberRow key={member.personId} member={member} viewerPersonId={viewerPersonId} />
      ))}
    </ul>
  );
}

export function invitationStatusLabel(status: string): string {
  if (status === "pending") return "Pending";
  if (status === "expired") return "Expired";
  if (status === "accepted") return "Accepted";
  if (status === "revoked") return "Revoked";
  return status;
}

export function isOpenInvitation(invitation: Pick<InvitationView, "status">): boolean {
  return invitation.status === "pending" || invitation.status === "expired";
}

function invitationPill(invitation: InvitationView): { tone: PillTone; text: string } {
  if (invitation.status === "pending") {
    return { tone: "amber", text: `Pending · expires ${formatDate(invitation.expiresAt)}` };
  }
  return { tone: "neutral", text: invitationStatusLabel(invitation.status) };
}

export function InvitationSummary({ invitation }: { invitation: InvitationView }): ReactNode {
  const pill = invitationPill(invitation);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground"
      >
        <Mail className="size-4" strokeWidth={1.9} />
      </span>
      <div className="min-w-0">
        <p className="break-words text-[0.9375rem] font-semibold">{invitation.inviteeLabel}</p>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[0.8125rem] text-muted-foreground">
            {invitation.forChild ? "Guardian" : roleLabel(invitation.invitedRole)}
          </span>
          <span className={pillClass(pill.tone, "tabular-nums")}>{pill.text}</span>
        </div>
      </div>
    </div>
  );
}

export function InvitationRow({
  invitation,
  actions,
}: {
  invitation: InvitationView;
  actions?: ReactNode;
}): ReactNode {
  return (
    <li className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", rowClass)}>
      <InvitationSummary invitation={invitation} />
      {actions === undefined ? null : (
        <div className="flex w-full gap-2 pl-12 sm:w-auto sm:pl-0">{actions}</div>
      )}
    </li>
  );
}

export function NoPendingInvitations(): ReactNode {
  return (
    <p className={cn(cardClass, "p-4 text-sm text-muted-foreground sm:p-5")}>
      No pending invitations.
    </p>
  );
}

export function PendingHeading({ count }: { count: number }): ReactNode {
  return (
    <div className="flex items-center gap-2">
      <h3 className="text-[0.9375rem] font-semibold">Pending invitations</h3>
      {count === 0 ? null : <span className={pillClass("neutral", "tabular-nums")}>{count}</span>}
    </div>
  );
}

export function OpenInvitationList({
  invitations,
}: {
  invitations: readonly InvitationView[];
}): ReactNode {
  const open = invitations.filter(isOpenInvitation);
  if (open.length === 0) return <NoPendingInvitations />;
  return (
    <ul aria-label="Pending invitations" className={cn(cardClass, "divide-y divide-border")}>
      {open.map((invitation) => (
        <InvitationRow invitation={invitation} key={invitation.id} />
      ))}
    </ul>
  );
}
