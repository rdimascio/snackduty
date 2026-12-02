export interface BlockedAccountErase {
  readonly soleOwnerTeams: readonly { readonly id: string; readonly name: string }[];
  readonly soleGuardianOf: readonly { readonly participantId: string }[];
}

export const ACCOUNT_ERASE_RETRY_MESSAGE =
  "Your account was not erased because it changed while we were erasing it. Try again.";

/** What the account page says when the server answers 409 to an account erase. */
export function accountEraseFailure(body: BlockedAccountErase): string {
  const reasons = [];
  if (body.soleOwnerTeams.length > 0) {
    const names = body.soleOwnerTeams.map((team) => team.name).join(", ");
    reasons.push(`you are the only owner of ${names}; add another owner or archive the team`);
  }
  if (body.soleGuardianOf.length > 0) {
    reasons.push("you are the only guardian of a child; erase that child's data first");
  }
  if (reasons.length === 0) return ACCOUNT_ERASE_RETRY_MESSAGE;
  return `Your account was not erased: ${reasons.join(", and ")}.`;
}
