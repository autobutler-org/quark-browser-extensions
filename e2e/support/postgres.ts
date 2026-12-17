import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

// A PostgreSQL the e2e Quark migrates and fills. stop drops it when this run started it.
export type Database = Readonly<{
  url: string;
  stop: () => Promise<void>;
}>;

// The image Quark's own CI and compose.yaml pin. A throwaway container, not a developer's database.
const image = "postgres:19";

type Ran = Readonly<{ code: number | null; stdout: string; stderr: string }>;

const run = (command: string, args: readonly string[]): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout.on("data", (chunk: Buffer) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    });
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const dockerMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

const needPostgres = (detail: string): Error =>
  new Error(
    `Quark's tests need PostgreSQL (${detail}). Set E2E_DATABASE_URL to an empty database, or install Docker so a throwaway ${image} container can be started.`,
  );

// E2E_DATABASE_URL is an empty database this run may migrate (CI's service container).
// Anything else, including a developer's QUARK_DATABASE_URL, is left alone: the tests
// start their own postgres:19 and remove it when they stop.
export const openDatabase = async (): Promise<Database> => {
  const given = process.env.E2E_DATABASE_URL;
  if (given !== undefined && given !== "") return { url: given, stop: () => Promise.resolve() };

  const name = `quark-e2e-pg-${randomBytes(4).toString("hex")}`;
  let started: Ran;
  try {
    started = await run("docker", [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-e",
      "POSTGRES_USER=quark",
      "-e",
      "POSTGRES_PASSWORD=quark",
      "-e",
      "POSTGRES_DB=quark",
      "-p",
      "127.0.0.1::5432",
      image,
    ]);
  } catch (error) {
    if (dockerMissing(error)) throw needPostgres("docker was not found");
    throw error;
  }
  if (started.code !== 0) throw needPostgres(started.stderr.trim() || `docker run exited ${started.code}`);

  const stop = async () => {
    await run("docker", ["rm", "-f", name]).catch(() => undefined);
  };
  try {
    const port = await publishedPort(name);
    await waitUntilReady(name);
    return { url: `postgres://quark:quark@127.0.0.1:${port}/quark?sslmode=disable`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
};

const publishedPort = async (name: string): Promise<string> => {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const listed = await run("docker", ["port", name, "5432/tcp"]);
    const port = listed.stdout
      .split("\n")
      .map((line) => line.match(/:(\d+)\s*$/)?.[1])
      .find((found) => found !== undefined);
    if (port !== undefined) return port;
    await sleep(200);
  }
  throw new Error(`docker did not publish a port for ${name}`);
};

// The official image starts a temporary server to initialize the data directory,
// shuts it down, then starts the one that stays up. pg_isready succeeds for the
// temporary server too, and a client that connects then gets its connection
// closed. The second "ready to accept connections" line is the server that stays.
const waitUntilReady = async (name: string): Promise<void> => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const logs = await run("docker", ["logs", name]);
    const ready = (logs.stdout + logs.stderr).split("database system is ready to accept connections").length - 1;
    if (ready >= 2) {
      const query = await run("docker", ["exec", name, "psql", "-U", "quark", "-d", "quark", "-c", "SELECT 1"]);
      if (query.code === 0) return;
    }
    await sleep(250);
  }
  throw new Error(`PostgreSQL in ${name} did not become ready within 60s`);
};
