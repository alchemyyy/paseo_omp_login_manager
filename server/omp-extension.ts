import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { CredentialIdentity } from "./account-model";

/** Carries the accounts Paseo pinned for an agent into its omp process */
export const ACCOUNT_PIN_ENV = "PASEO_OMP_ACCOUNT_PIN";

export interface AccountPinRequest extends CredentialIdentity {
  /** omp credential provider id, such as `anthropic` */
  provider: string;
}

const EXTENSION_FILE = "paseo-account-pin.ts";

// An omp extension (loaded from <agent dir>/extensions by every omp process, and rebound to every
// subagent) that locks a Paseo-pinned chat to its account. omp's own pin is only a preference: once
// the pinned account is used up or blocked, omp moves the session to another stored account. This
// extension instead restricts the session to the pinned account with omp's `sessions.restrict`, so
// when that account cannot serve, the request fails instead of borrowing another account.
//
// A lock is recorded in the session file as a `paseo-account-lock` entry (a digest of omp's
// identity key, like omp's own `credential_pin` entries, so no email lands in the file) and
// re-applied whenever the process opens the session. A main session takes its lock from that
// entry, else from the accounts Paseo names in PASEO_OMP_ACCOUNT_PIN (a JSON array of picks, set
// for a new agent's draft pick and for every reopen of a pinned agent), else from a
// `/session pin <account>` it receives, which also moves an existing lock. Subagents follow the
// main session's locks. Without a lock the extension does nothing.
const EXTENSION_SOURCE = `// Written by Paseo's Login manager plugin (omp-login-manager), which overwrites this file.
// Locks a chat pinned in Paseo to its account; inert in sessions without a pin.
import { createHash } from "node:crypto";

const LOCK_ENTRY = "paseo-account-lock";
// Provider -> account digest the main session is locked to; its subagents follow it
const processLocks = new Map();
// "<provider> <session id>" -> account digest the restriction installed, or null when unresolved
const applied = new Map();

function readPicks() {
  const raw = process.env.${ACCOUNT_PIN_ENV};
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((pick) => typeof pick?.provider === "string") : [];
  } catch {
    return [];
  }
}

const digest = (provider, identityKey) => createHash("sha256").update(provider + "\\0" + identityKey).digest("hex");
const same = (wanted, actual) => !wanted || (typeof actual === "string" && actual.toLowerCase() === wanted.toLowerCase());

// The latest lock per provider on the session's current branch
function recordedLocks(sessionManager) {
  const locks = new Map();
  for (const entry of sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== LOCK_ENTRY) continue;
    const { provider, account } = entry.data ?? {};
    if (typeof provider === "string" && typeof account === "string") locks.set(provider, account);
  }
  return locks;
}

// Restricts the session to the locked account. An account that is no longer stored allows nothing,
// so the chat fails instead of moving; resolution is retried until it succeeds.
async function enforce(auth, provider, sessionId, account) {
  const key = provider + " " + sessionId;
  if (applied.get(key) === account) return;
  await auth.credentials.reload();
  const entry = auth.credentials.snapshot().credentials.find(
    (candidate) => candidate.provider === provider && candidate.identityKey && digest(provider, candidate.identityKey) === account,
  );
  auth.sessions.restrict(provider, sessionId, entry ? [entry.identityKey] : []);
  applied.set(key, entry ? account : null);
}

// Locks the session to a stored credential and records the lock; false when omp has no identity
// key (the key sessions.restrict matches) for it
function lock(pi, auth, provider, sessionId, credentialId, locks) {
  const identityKey = auth.credentials
    .snapshot()
    .credentials.find((candidate) => candidate.id === credentialId && candidate.provider === provider)?.identityKey;
  if (!identityKey) return false;
  const account = digest(provider, identityKey);
  auth.sessions.restrict(provider, sessionId, [identityKey]);
  applied.set(provider + " " + sessionId, account);
  if (locks.get(provider) !== account) pi.appendEntry(LOCK_ENTRY, { provider, account });
  locks.set(provider, account);
  return true;
}

// omp's /session pin selector match (slash-commands/helpers/session-pin.ts): 1-based position,
// "active", or an exact label or identity field
function accountLabel(account) {
  const base = account.email || account.accountId || account.projectId;
  const org = account.orgName || account.orgId;
  const label = base ? (org && org !== base ? base + " (" + org + ")" : base) : undefined;
  return (label ?? account.enterpriseUrl?.trim()) || "OAuth credential #" + account.credentialId;
}

function matchAccounts(accounts, selector) {
  const wanted = selector.trim().toLowerCase();
  if (!wanted) return [];
  if (wanted === "active") return accounts.filter((account) => account.active);
  if (/^\\d+$/.test(wanted)) {
    const positioned = accounts.find((account) => account.position === Number(wanted) - 1);
    if (positioned) return [positioned];
  }
  return accounts.filter((account) =>
    [
      accountLabel(account),
      account.email,
      account.accountId,
      account.projectId,
      account.enterpriseUrl,
      account.orgId,
      account.orgName,
      "OAuth credential #" + account.credentialId,
    ].some((value) => value?.trim().toLowerCase() === wanted),
  );
}

export default function paseoAccountPin(pi) {
  const picks = readPicks();

  async function hold(ctx) {
    const auth = ctx.modelRegistry.authStorage;
    const sessionId = ctx.sessionManager.getSessionId();
    if (ctx.agent?.kind === "sub") {
      for (const [provider, account] of processLocks) await enforce(auth, provider, sessionId, account);
      return;
    }
    const locks = recordedLocks(ctx.sessionManager);
    for (const pick of picks) {
      if (locks.has(pick.provider)) continue;
      await auth.credentials.reload();
      const account = auth.oauth
        .accounts(pick.provider, sessionId)
        .find((candidate) => same(pick.email, candidate.email) && same(pick.accountId, candidate.accountId) && same(pick.orgId, candidate.orgId));
      if (!account || !lock(pi, auth, pick.provider, sessionId, account.credentialId, locks)) {
        pi.logger.warn("paseo-account-pin: could not lock the chosen account", { provider: pick.provider });
        continue;
      }
      auth.sessions.pin(pick.provider, sessionId, account.credentialId);
    }
    processLocks.clear();
    for (const [provider, account] of locks) {
      processLocks.set(provider, account);
      await enforce(auth, provider, sessionId, account);
    }
  }

  pi.on("session_start", (_event, ctx) => hold(ctx));
  pi.on("before_agent_start", (_event, ctx) => hold(ctx));

  // A pin moves the lock first: omp refuses to pin an account outside the session's restriction
  pi.on("input", async (event, ctx) => {
    const command = /^\\/session\\s+pin\\s+(\\S[\\s\\S]*)$/.exec(event.text.trim());
    if (!command || ctx.agent?.kind === "sub" || !ctx.isIdle()) return;
    const provider = ctx.model?.provider;
    if (!provider) return;
    const auth = ctx.modelRegistry.authStorage;
    const sessionId = ctx.sessionManager.getSessionId();
    await auth.credentials.reload();
    const matches = matchAccounts(auth.oauth.accounts(provider, sessionId), command[1]);
    // Anything else leaves the lock alone, and omp reports why it cannot pin
    if (matches.length !== 1) return;
    const locks = recordedLocks(ctx.sessionManager);
    if (lock(pi, auth, provider, sessionId, matches[0].credentialId, locks)) processLocks.set(provider, locks.get(provider));
  });
}
`;

/** omp's agent directory for an environment, resolved as omp and Paseo's omp provider do */
export function ompAgentDir(env: NodeJS.ProcessEnv, homeDir: string): string {
  const raw = env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE;
  const profile = raw?.trim() && raw.trim() !== "default" ? raw.trim() : null;
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (!profile && configured) {
    const expanded = configured === "~" || configured.startsWith("~/") || configured.startsWith("~\\")
      ? path.join(homeDir, configured.slice(1))
      : configured;
    return path.resolve(expanded);
  }
  const configRoot = path.join(homeDir, env.PI_CONFIG_DIR || ".omp");
  return path.join(profile ? path.join(configRoot, "profiles", profile) : configRoot, "agent");
}

/** Installs or updates the account-pin extension in the agent directory the omp process will use */
export async function installPinExtension(env: NodeJS.ProcessEnv): Promise<void> {
  const directory = path.join(ompAgentDir(env, homedir()), "extensions");
  const file = path.join(directory, EXTENSION_FILE);
  const current = await readFile(file, "utf8").catch(() => null);
  if (current === EXTENSION_SOURCE) return;
  await mkdir(directory, { recursive: true });
  await writeFile(file, EXTENSION_SOURCE, "utf8");
}
