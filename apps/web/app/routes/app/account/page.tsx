import type { ReactNode } from "react";

import type { Context, PageDef } from "@lesto/web";
import { ACCOUNT_ERASE_CONFIRMATION } from "@snackday/domain";

import { loadAccountPage } from "../../../account/account-data";
import type { AccountPageData } from "../../../account/account-data";
import { EmptyState } from "../../../components/states/empty-state";
import { Avatar } from "../../../components/ui/avatar";
import { PageHeader } from "../../../components/ui/page-header";
import { cardClass, linkClass } from "../../../components/ui/styles";
import AccountErasure from "../../../islands/account-erasure";
import { appServices } from "../../../lib/server/app-services";
import { cn } from "../../../lib/utils";

const load = async (c: Context<"/app/account">): Promise<AccountPageData> => {
  const services = appServices(c);
  if (services === undefined) return { state: "signed-out" };
  return loadAccountPage(services, c.header("cookie"));
};

function Profile({ displayName }: { displayName: string }): ReactNode {
  return (
    <section aria-label="Profile" className={cn(cardClass, "flex items-center gap-4 p-4 sm:p-5")}>
      <Avatar name={displayName} size="lg" />
      <div className="min-w-0">
        <p className="break-words text-[1.0625rem] font-semibold">{displayName}</p>
        <p className="mt-0.5 text-[0.8125rem] text-muted-foreground">Signed in to Snackday</p>
      </div>
    </section>
  );
}

function AccountPage(data: AccountPageData): ReactNode {
  return (
    <div className="max-w-2xl">
      <PageHeader
        description={
          <>
            Read what we keep and why in the{" "}
            <a className={linkClass} href="/privacy">
              privacy policy
            </a>
            .
          </>
        }
        title="Account"
      />
      <div className="mt-8">
        {data.state === "signed-out" ? (
          <EmptyState
            description="Sign in to see and erase the data you manage."
            title="Signed out"
          />
        ) : (
          <div className="space-y-10">
            <Profile displayName={data.displayName} />
            <AccountErasure confirmation={ACCOUNT_ERASE_CONFIRMATION} managed={data.children} />
          </div>
        )}
      </div>
    </div>
  );
}

const page: PageDef<"/app/account", AccountPageData> = {
  component: AccountPage,
  load,
  metadata: () => ({
    title: "Account — Snackday",
    description: "Erase your account or your children's data.",
    meta: [{ name: "robots", content: "noindex, nofollow" }],
  }),
};

export default page;
