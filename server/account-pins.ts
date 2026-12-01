import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  PluginBeforeRequests,
  PluginHandlerContext,
  PluginSessionOpenRequest,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  type listAccountPinsRpc,
  modelProvider,
  NEW_WORKSPACE_DRAFT,
  type pinAccountRpc,
  type pinDraftAccountRpc,
  type preferences,
} from "../shared/contracts";
import { redactEmails } from "../shared/redact";
import { buildPinnableCredentials, type PinnableCredential } from "./account-model";
import { exportOmpCredentials } from "./accounts";
import { ACCOUNT_PIN_ENV, type AccountPinRequest, installPinExtension } from "./omp-extension";
import { loadProviderLaunch, paseoHome } from "./provider-command";

// A no-turn slash command answers at once; the margin covers a busy daemon
const PIN_TIMEOUT_MS = 30_000;
// omp's reply to a successful `/session pin <account>` (slash-commands/builtin-session.ts)
const PINNED_REPLY = /^Pinned .+ to this session for /;
// Covers creating a worktree between a workspace.create request and its workspace.created event
const NEW_WORKSPACE_CLAIM_TTL_MS = 5 * 60_000;

/** Agent id → omp provider → pinned account key */
const PinStoreSchema = z.record(z.string(), z.record(z.string(), z.string()));
type PinStore = z.infer<typeof PinStoreSchema>;
const PIN_STORE_FILE = path.join(paseoHome(), "plugin-data", "omp-login-manager", "account-pins.json");

type PreferencesSettings = PluginSettings<(typeof preferences)["schema"]>;

let pinStore: Promise<PinStore> | null = null;
let pendingWrite: Promise<void> = Promise.resolve();
// Draft scope → account key for the next omp agent created there. In memory: a daemon restart
// returns drafts to Auto.
const draftPicks = new Map<string, string>();
// The new-workspace screen's pick, claimed by the workspace.create that sends its first message
let claimedNewWorkspacePick: { accountKey: string; claimedAt: number } | null = null;

/** Builds the `pins.*` handlers; labels and replies follow the redactEmails preference */
export function createPinHandlers(settings: PreferencesSettings) {
  const listAccountPins = async (_input: object): Promise<RpcOutput<typeof listAccountPinsRpc>> => {
    const [credentials, pins, redacting] = await Promise.all([readPinnable(), loadPins(), readRedacting(settings)]);
    return {
      accounts: credentials.map(({ key, provider, selector }) => ({
        key,
        provider,
        label: redacting ? redactEmails(selector) : selector,
      })),
      pins,
      drafts: Object.fromEntries(draftPicks),
    };
  };

  const pinDraftAccount = async ({
    scope,
    accountKey,
  }: RpcInput<typeof pinDraftAccountRpc>): Promise<RpcOutput<typeof pinDraftAccountRpc>> => {
    if (accountKey === null) {
      draftPicks.delete(scope);
      return {};
    }
    if (!(await readPinnable()).some((candidate) => candidate.key === accountKey)) {
      throw new Error("omp no longer stores that account; log in to it again");
    }
    draftPicks.set(scope, accountKey);
    return {};
  };

  /** Sends `/session pin` to the agent's omp session and remembers the pick once omp confirms it */
  const pinAccount = async (
    { agentId, accountKey }: RpcInput<typeof pinAccountRpc>,
    { paseo }: PluginHandlerContext,
  ): Promise<RpcOutput<typeof pinAccountRpc>> => {
    const redacting = await readRedacting(settings);
    const account = (await readPinnable()).find((candidate) => candidate.key === accountKey);
    if (!account) throw new Error("omp no longer stores that account; log in to it again");
    const agent = paseo.agents.ref(agentId);
    await agent.refresh();
    const snapshot = agent.current();
    if (!snapshot) throw new Error("Paseo no longer has that agent");
    if (snapshot.provider !== "omp") throw new Error("Only omp agents can switch accounts");
    if (modelProvider(snapshot.model) !== account.provider) {
      throw new Error(`The agent's model no longer uses ${account.provider}`);
    }
    // omp refuses to pin while streaming, and Paseo would queue the command behind the turn
    if (snapshot.status === "running") throw new Error("Wait for the agent's turn to finish, then switch accounts");
    const result = await agent.run(`/session pin ${account.selector}`, { timeoutMs: PIN_TIMEOUT_MS });
    const reply = result.lastMessage?.trim() ?? "";
    if (!PINNED_REPLY.test(reply)) {
      const failure = reply || result.error || `omp did not confirm the switch (${result.status})`;
      throw new Error(redacting ? redactEmails(failure) : failure);
    }
    const pins = await loadPins();
    pins[agentId] = { ...pins[agentId], [account.provider]: account.key };
    await savePins(pins);
    return { message: redacting ? redactEmails(reply) : reply };
  };

  return { listAccountPins, pinAccount, pinDraftAccount };
}

/** A workspace.create that starts an omp agent claims the new-workspace screen's pick */
export function claimNewWorkspacePick(request: PluginBeforeRequests["workspace.create"]): void {
  const accountKey = draftPicks.get(NEW_WORKSPACE_DRAFT);
  if (accountKey === undefined || request.agent?.config.provider !== "omp") return;
  claimedNewWorkspacePick = { accountKey, claimedAt: Date.now() };
}

/**
 * Hands a claimed new-workspace pick to the workspace that was just created. Paseo provisions the
 * workspace, then creates its first agent, so the pick is in place before that agent opens.
 */
export function moveClaimedPick(workspaceId: string): void {
  const claim = claimedNewWorkspacePick;
  claimedNewWorkspacePick = null;
  if (!claim || Date.now() - claim.claimedAt > NEW_WORKSPACE_CLAIM_TTL_MS) return;
  if (draftPicks.get(NEW_WORKSPACE_DRAFT) === claim.accountKey) draftPicks.delete(NEW_WORKSPACE_DRAFT);
  draftPicks.set(workspaceId, claim.accountKey);
}

/** Drops an archived workspace's draft pick */
export function forgetDraftPick(workspaceId: string): void {
  draftPicks.delete(workspaceId);
}

/**
 * Hands an omp agent's pinned accounts to its process: the account-pin extension reads the variable
 * added here, pins the account before the first turn, and keeps the chat locked to it. A new agent
 * takes its workspace's draft pick, used once and remembered as the agent's pin so its control shows
 * it; a reopened agent gets the pins remembered for it, which locks chats pinned before the lock
 * existed. A lock already recorded in the session wins over the variable.
 */
export async function applyAccountPins(request: PluginSessionOpenRequest): Promise<PluginSessionOpenRequest | void> {
  if (request.provider !== "omp" || request.purpose !== "interactive") return;
  try {
    let draftKey: string | undefined;
    if (request.reason === "create") {
      if (request.workspaceId === null) return;
      draftKey = draftPicks.get(request.workspaceId);
      if (draftKey === undefined) return;
      draftPicks.delete(request.workspaceId);
    }
    const pins = await loadPins();
    const accountKeys = draftKey === undefined ? Object.values(pins[request.agentId] ?? {}) : [draftKey];
    if (accountKeys.length === 0) return;
    const accounts = (await readPinnable()).filter((candidate) => accountKeys.includes(candidate.key));
    if (accounts.length === 0) return;
    if (draftKey !== undefined) {
      pins[request.agentId] = { [accounts[0]!.provider]: draftKey };
      await savePins(pins);
    }
    await installPinExtension({ ...loadProviderLaunch("omp").env, ...request.env });
    const picks: AccountPinRequest[] = accounts.map((account) => ({ provider: account.provider, ...account.identity }));
    return { ...request, env: { ...request.env, [ACCOUNT_PIN_ENV]: JSON.stringify(picks) } };
  } catch (error) {
    // The agent still starts; a new one on the account omp picks (its control then shows Auto), a
    // reopened one under the lock its session recorded, if any
    console.error("[omp-login-manager] Applying the agent's account pins failed", error);
  }
}

/** Drops an archived agent's remembered pins */
export async function forgetAgentPins(agentId: string): Promise<void> {
  const pins = await loadPins();
  if (!(agentId in pins)) return;
  delete pins[agentId];
  await savePins(pins);
}

async function readPinnable(): Promise<PinnableCredential[]> {
  const credentials = await exportOmpCredentials(loadProviderLaunch("omp"));
  return credentials === null ? [] : buildPinnableCredentials(credentials);
}

async function readRedacting(settings: PreferencesSettings): Promise<boolean> {
  const state = await settings.read();
  return state.status === "ready" && state.values.redactEmails;
}

/** The pin store, read once per daemon; a missing or corrupt file starts empty */
function loadPins(): Promise<PinStore> {
  pinStore ??= readFile(PIN_STORE_FILE, "utf8").then(
    (text) => {
      try {
        const parsed = PinStoreSchema.safeParse(JSON.parse(text));
        return parsed.success ? parsed.data : {};
      } catch {
        return {};
      }
    },
    () => ({}),
  );
  return pinStore;
}

/** Writes the store atomically; writes are serialized so a slow one cannot overwrite a newer one */
function savePins(pins: PinStore): Promise<void> {
  const write = pendingWrite.then(async () => {
    await mkdir(path.dirname(PIN_STORE_FILE), { recursive: true });
    const temporary = `${PIN_STORE_FILE}.tmp`;
    await writeFile(temporary, JSON.stringify(pins), "utf8");
    await rename(temporary, PIN_STORE_FILE);
  });
  pendingWrite = write.catch(() => {});
  return write;
}
