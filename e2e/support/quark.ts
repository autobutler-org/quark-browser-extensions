import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { Client } from "pg";
import { freePort } from "./listen.ts";
import { openDatabase, type Database } from "./postgres.ts";
import { legacy } from "./seed.ts";

export type Target = Readonly<{
  server: string;
  // Puts the legacy account straight into the server's store.
  addLegacy: () => Promise<void>;
  stop: () => Promise<void>;
}>;

const waitForUp = async (server: string, exited: () => string | null): Promise<void> => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const exit = exited();
    if (exit !== null) throw new Error(`quark serve exited before it answered: ${exit}`);
    try {
      const response = await fetch(`${server}/api/v0/auth/status`);
      if (response.ok) return;
    } catch {
      // Not listening yet: try again.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`quark serve did not answer at ${server} within 60s`);
};

const stopChild = async (child: ChildProcess, exited: () => boolean): Promise<void> => {
  if (exited()) return;
  const done = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (!exited()) child.kill("SIGKILL");
};

// An account a Quark from before auth keys made: a bcrypt password hash
// (Quark still verifies bcrypt) and no auth key. The same columns Quark's
// own legacy fixture writes.
const insertLegacy = async (databaseUrl: string): Promise<void> => {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(
      "INSERT INTO users (username, password_hash, recovery_phrase_hash, is_admin) VALUES ($1, $2, '', 1)",
      [legacy.username, bcrypt.hashSync(legacy.password, 4)],
    );
    // After autobutler-org/quark#4115 an account with no row in user_app_grants is
    // refused on /vault, admin or not. v0.70.0 has no such table. A migrated
    // account holds the vault grant, so the fixture does too when the table exists.
    await client.query("INSERT INTO user_app_grants (user_id, app_id) SELECT id, 'vault' FROM users WHERE username = $1", [
      legacy.username,
    ]).catch((error: unknown) => {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "42P01") return;
      throw error;
    });
  } finally {
    await client.end();
  }
};

// Starts `quark serve --insecure` from a binary scripts/build-quark.sh built.
// Quark v0.70.0 keeps accounts in PostgreSQL only. HOME is still a fresh
// directory, because the server keeps its files there, and a developer's
// QUARK_DATABASE_URL is not reused: the tests migrate whatever database they
// are given.
export const startQuark = async (binary: string, logFile: string, port?: number): Promise<Target> => {
  if (!existsSync(binary)) {
    throw new Error(`No Quark binary at ${binary}. Build one with QUARK_SRC=/path/to/quark scripts/build-quark.sh.`);
  }
  port ??= await freePort();
  const home = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "quark-e2e-"));
  const database = await openDatabase();
  const log = createWriteStream(logFile);
  const { QUARK_DATABASE_URL: _developerDatabase, ...env } = process.env;
  const child = spawn(binary, ["serve", "--insecure"], {
    env: { ...env, HOME: home, PORT: String(port), QUARK_DATABASE_URL: database.url },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  let exit: string | null = null;
  child.on("exit", (code, signal) => (exit = `code ${code} signal ${signal} (log: ${logFile})`));
  const server = `http://127.0.0.1:${port}`;

  const stop = async (opened: Database) => {
    await stopChild(child, () => exit !== null);
    log.end();
    await opened.stop();
    await rm(home, { recursive: true, force: true });
  };

  try {
    await waitForUp(server, () => exit);
  } catch (error) {
    await stop(database);
    throw error;
  }

  return {
    server,
    addLegacy: () => insertLegacy(database.url),
    stop: () => stop(database),
  };
};
