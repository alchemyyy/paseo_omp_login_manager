import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { startAccountPills } from "./client/account-pills";
import { AccountsItem } from "./client/accounts-item";

export default function contribute(client: PluginClientContext) {
  const accountPills = startAccountPills(client);
  const { DraftAccountControls } = accountPills;
  // The sidebar stays mounted while it is collapsed, so it hosts the draft composers' controls,
  // which Paseo gives no mount point of their own
  function AccountsSidebarItem(props: PluginSidebarItemProps) {
    return (
      <>
        <AccountsItem {...props} />
        <DraftAccountControls theme={props.theme} />
      </>
    );
  }
  // NOTE: the id predates Claude Code support; keep it so users' sidebar order and visibility survive
  const removeSidebarItem = client.addSidebarHeaderItem({
    id: "omp-accounts",
    title: "Accounts",
    Component: AccountsSidebarItem,
  });
  return () => {
    accountPills.stop();
    void removeSidebarItem();
  };
}
