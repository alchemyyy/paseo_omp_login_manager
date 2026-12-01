import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  applyAccountPins,
  claimNewWorkspacePick,
  createPinHandlers,
  forgetAgentPins,
  forgetDraftPick,
  moveClaimedPick,
} from "./server/account-pins";
import { listAccounts } from "./server/accounts";
import { cancelLogin, loginInput, loginStatus, startLogin, stopCurrentLogin } from "./server/login";
import { removeAccount } from "./server/remove";
import {
  cancelLoginRpc,
  listAccountPinsRpc,
  listAccountsRpc,
  loginInputRpc,
  loginStatusRpc,
  pinAccountRpc,
  pinDraftAccountRpc,
  preferences,
  removeAccountRpc,
  startLoginRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const { listAccountPins, pinAccount, pinDraftAccount } = createPinHandlers(settings);
  server.handle(listAccountsRpc, listAccounts);
  server.handle(removeAccountRpc, removeAccount);
  server.handle(startLoginRpc, startLogin);
  server.handle(loginStatusRpc, loginStatus);
  server.handle(loginInputRpc, loginInput);
  server.handle(cancelLoginRpc, cancelLogin);
  server.handle(listAccountPinsRpc, listAccountPins);
  server.handle(pinAccountRpc, pinAccount);
  server.handle(pinDraftAccountRpc, pinDraftAccount);
  const stopHooks = [
    server.on("agent.archived", ({ agent }) => forgetAgentPins(agent.id)),
    server.before("workspace.create", ({ request }) => claimNewWorkspacePick(request)),
    server.on("workspace.created", ({ workspace }) => moveClaimedPick(workspace.id)),
    server.on("workspace.archived", ({ workspace }) => forgetDraftPick(workspace.id)),
    server.before("agent.session_open", ({ request }) => applyAccountPins(request)),
  ];
  return () => {
    for (const stop of stopHooks) stop();
    void stopCurrentLogin();
  };
}
