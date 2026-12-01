import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ACCOUNT_PIN_ENV, installPinExtension, ompAgentDir } from "./omp-extension.ts";

const HOME = path.resolve("/home/me");

test("The account-pin extension goes where the agent's omp loads extensions from", () => {
  assert.equal(ompAgentDir({}, HOME), path.join(HOME, ".omp", "agent"));
  assert.equal(ompAgentDir({ OMP_PROFILE: "work" }, HOME), path.join(HOME, ".omp", "profiles", "work", "agent"));
  assert.equal(ompAgentDir({ OMP_PROFILE: "default" }, HOME), path.join(HOME, ".omp", "agent"));
  assert.equal(ompAgentDir({ PI_PROFILE: "work" }, HOME), path.join(HOME, ".omp", "profiles", "work", "agent"));
  assert.equal(ompAgentDir({ PI_CONFIG_DIR: ".pi" }, HOME), path.join(HOME, ".pi", "agent"));
  assert.equal(ompAgentDir({ PI_CODING_AGENT_DIR: "~/agents/omp" }, HOME), path.join(HOME, "agents", "omp"));
});

test("A profile wins over PI_CODING_AGENT_DIR, and OMP_PROFILE over PI_PROFILE", () => {
  const custom = path.resolve("/data/omp-agent");
  assert.equal(ompAgentDir({ PI_CODING_AGENT_DIR: custom }, HOME), custom);
  assert.equal(
    ompAgentDir({ PI_CODING_AGENT_DIR: custom, OMP_PROFILE: "work" }, HOME),
    path.join(HOME, ".omp", "profiles", "work", "agent"),
  );
  assert.equal(
    ompAgentDir({ OMP_PROFILE: "work", PI_PROFILE: "other" }, HOME),
    path.join(HOME, ".omp", "profiles", "work", "agent"),
  );
});

interface StoredAccount {
  id: number;
  provider: string;
  email: string;
  identityKey: string;
}

const ALICE: StoredAccount = { id: 1, provider: "anthropic", email: "alice@example.com", identityKey: "email:alice@example.com" };
const BOB: StoredAccount = { id: 2, provider: "anthropic", email: "bob@example.com", identityKey: "email:bob@example.com" };

type Handler = (event: unknown, ctx: unknown) => unknown;

/** omp's auth storage as the extension uses it; records restrictions and pins */
class FakeAuth {
  readonly stored: StoredAccount[];
  readonly restrictions = new Map<string, string[]>();
  readonly pins: number[] = [];
  readonly credentials = {
    reload: async () => {},
    snapshot: () => ({ credentials: this.stored.map(({ id, provider, identityKey }) => ({ id, provider, identityKey })) }),
  };
  readonly oauth = {
    accounts: (provider: string) =>
      this.stored
        .filter((account) => account.provider === provider)
        .map((account, position) => ({ position, credentialId: account.id, email: account.email, active: false })),
  };
  readonly sessions = {
    restrict: (provider: string, sessionId: string, keys: readonly string[]) => {
      this.restrictions.set(`${provider} ${sessionId}`, [...keys]);
      return Symbol("lease");
    },
    pin: (_provider: string, _sessionId: string, credentialId: number) => {
      this.pins.push(credentialId);
      return true;
    },
  };

  constructor(stored: StoredAccount[]) {
    this.stored = stored;
  }
}

let loads = 0;

/** Installs the extension, then loads it as a fresh omp process would, with `env` as its environment */
async function startOmp(env: Record<string, string>) {
  const agentDir = await mkdtemp(path.join(tmpdir(), "omp-agent-"));
  await installPinExtension({ PI_CODING_AGENT_DIR: agentDir });
  // A query makes every load a new module instance, as a new process has
  loads += 1;
  const url = `${pathToFileURL(path.join(agentDir, "extensions", "paseo-account-pin.ts")).href}?process=${loads}`;
  // The module is the file installPinExtension just wrote, so it cannot be imported statically
  const { default: factory } = (await import(url)) as { default: (pi: unknown) => void };
  /** One session of that process: binds a fresh extension instance, as omp does for each session */
  return (options: { sessionId: string; kind: "main" | "sub"; auth: FakeAuth; entries?: unknown[] }) => {
    const handlers = new Map<string, Handler>();
    const entries = options.entries ?? [];
    const pi = {
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
      logger: { warn: () => {} },
    };
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      factory(pi);
    } finally {
      for (const key of Object.keys(env)) if (!(key in saved)) delete process.env[key];
    }
    const ctx = {
      modelRegistry: { authStorage: options.auth },
      sessionManager: { getSessionId: () => options.sessionId, getBranch: () => entries },
      agent: { kind: options.kind },
      model: { provider: "anthropic" },
      isIdle: () => true,
    };
    return {
      entries,
      startTurn: () => handlers.get("before_agent_start")!({ type: "before_agent_start" }, ctx),
      input: (text: string) => handlers.get("input")!({ type: "input", text, source: "rpc" }, ctx),
    };
  };
}

const pick = (account: StoredAccount) =>
  ({ [ACCOUNT_PIN_ENV]: JSON.stringify([{ provider: account.provider, email: account.email }]) });

test("A chat Paseo pinned is held to that account, also after its process restarts", async () => {
  const auth = new FakeAuth([ALICE, BOB]);
  const chat = (await startOmp(pick(BOB)))({ sessionId: "s1", kind: "main", auth });
  await chat.startTurn();
  assert.deepEqual(auth.restrictions.get("anthropic s1"), [BOB.identityKey]);
  assert.deepEqual(auth.pins, [BOB.id]);

  // A later process without the variable restores the lock from the session file
  const restartedAuth = new FakeAuth([ALICE, BOB]);
  const resumed = (await startOmp({}))({ sessionId: "s1", kind: "main", auth: restartedAuth, entries: chat.entries });
  await resumed.startTurn();
  assert.deepEqual(restartedAuth.restrictions.get("anthropic s1"), [BOB.identityKey]);
  assert.deepEqual(restartedAuth.pins, []);
});

test("A recorded lock wins over the variable, and a removed account fails closed", async () => {
  const first = new FakeAuth([ALICE, BOB]);
  const chat = (await startOmp(pick(ALICE)))({ sessionId: "s1", kind: "main", auth: first });
  await chat.startTurn();

  const withoutAlice = new FakeAuth([BOB]);
  const resumed = (await startOmp(pick(BOB)))({ sessionId: "s1", kind: "main", auth: withoutAlice, entries: chat.entries });
  await resumed.startTurn();
  assert.deepEqual(withoutAlice.restrictions.get("anthropic s1"), []);
});

test("/session pin moves the lock before omp pins; a selector omp cannot resolve leaves it", async () => {
  const auth = new FakeAuth([ALICE, BOB]);
  const chat = (await startOmp(pick(ALICE)))({ sessionId: "s1", kind: "main", auth });
  await chat.startTurn();

  await chat.input("/session pin nobody@example.com");
  assert.deepEqual(auth.restrictions.get("anthropic s1"), [ALICE.identityKey]);

  await chat.input("/session pin 2");
  assert.deepEqual(auth.restrictions.get("anthropic s1"), [BOB.identityKey]);
  await chat.startTurn();
  assert.deepEqual(auth.restrictions.get("anthropic s1"), [BOB.identityKey]);
});

test("Subagents follow the chat's lock, and an unpinned chat is left to omp", async () => {
  const auth = new FakeAuth([ALICE, BOB]);
  const openSession = await startOmp(pick(BOB));
  await openSession({ sessionId: "s1", kind: "main", auth }).startTurn();
  await openSession({ sessionId: "sub-1", kind: "sub", auth }).startTurn();
  assert.deepEqual(auth.restrictions.get("anthropic sub-1"), [BOB.identityKey]);

  const unpinned = new FakeAuth([ALICE, BOB]);
  await (await startOmp({}))({ sessionId: "s2", kind: "main", auth: unpinned }).startTurn();
  assert.equal(unpinned.restrictions.size, 0);
});
