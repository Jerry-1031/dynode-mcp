import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listSessions, SharedSession } from "./sessions.js";

type Data = Record<string, unknown>;
type Reply = { ok: true; data: Data } | { ok: false; error: string };

const executable = process.env.DYNODE_EXECUTABLE;
const dataFile = process.env.DYNODE_GAME_DATA;

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

export async function localFile(path: string): Promise<string> {
  const absolute = resolve(path);
  if (!isAbsolute(path)) throw new Error("Use an absolute local file path.");
  const file = await stat(absolute).catch(() => undefined);
  if (!file?.isFile()) throw new Error(`File does not exist or is not readable: ${absolute}`);
  return absolute;
}

export async function outputFile(path: string, extension: string): Promise<string> {
  if (!isAbsolute(path) || !path.toLowerCase().endsWith(extension)) {
    throw new Error(`Use an absolute output path ending in ${extension}.`);
  }
  const absolute = resolve(path);
  const parent = await stat(dirname(absolute)).catch(() => undefined);
  if (!parent?.isDirectory()) throw new Error("Create the output's parent directory first.");
  return absolute;
}

export class Editor {
  private dir: string | undefined;
  private child: ChildProcess | undefined;
  private sequence = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private cleanup?: () => void;
  private shared?: SharedSession;

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  sessions() {
    return this.enqueue(async () => ({
      attached: this.shared?.sessionId ?? null, sessions: await listSessions(),
    }));
  }

  attach(sessionId: string, signal: AbortSignal) {
    return this.enqueue(async () => {
      if (this.shared) throw new Error("Detach from the current session before attaching again.");
      signal.throwIfAborted();
      this.shared = await SharedSession.claim(sessionId);
      try {
        return await this.send("attach", {}, signal);
      } catch (error) {
        await this.shared.release();
        this.shared = undefined;
        throw error;
      }
    });
  }

  detach() {
    return this.enqueue(async () => {
      const sessionId = this.shared?.sessionId ?? null;
      await this.shared?.release();
      this.shared = undefined;
      return { detached: sessionId, mode: "independent" };
    });
  }

  async close() {
    await this.detach().catch(console.error);
    if (this.cleanup) {
      process.off("exit", this.cleanup);
      this.cleanup();
    }
  }

  private async launch(): Promise<string> {
    if (this.dir) {
      if (this.child?.exitCode === null && this.child.signalCode === null) return this.dir;
      throw new Error("The DyNode window closed. Reconnect the MCP server to start a new editor session.");
    }
    if (!executable) throw new Error("Set DYNODE_EXECUTABLE to the absolute path of a DyNode build containing the MCP bridge.");
    const program = await localFile(executable);
    const args = dataFile ? ["-game", await localFile(dataFile)] : [];
    const dir = await mkdtemp(join(tmpdir(), "dynode-mcp-"));
    try {
      const child = spawn(program, args, {
        cwd: dataFile ? dirname(args[1]) : dirname(program),
        env: { ...process.env, DYNODE_MCP_BRIDGE: dir },
        stdio: "ignore",
      });
      await new Promise<void>((done, fail) => {
        child.once("spawn", done);
        child.once("error", fail);
      });
      child.on("error", error => console.error(`DyNode: ${error.message}`));
      this.child = child;
      this.dir = dir;
      this.cleanup = () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // A leftover private temp directory has no effect on other sessions.
        }
      };
      process.once("exit", this.cleanup);
      child.unref();
      return dir;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  request(action: string, args: Data, signal?: AbortSignal): Promise<Data> {
    return this.requestSequence([{ action, args }], signal).then(([data]) => data);
  }

  requestSequence(requests: { action: string; args: Data }[], signal?: AbortSignal): Promise<Data[]> {
    return this.enqueue(async () => {
      const replies: Data[] = [];
      for (const { action, args } of requests) {
        signal?.throwIfAborted();
        replies.push(await this.send(action, args, signal));
      }
      return replies;
    });
  }

  private async send(action: string, args: Data, signal?: AbortSignal): Promise<Data> {
    const shared = this.shared;
    await shared?.check();
    const dir = shared?.dir ?? await this.launch();
    const id = String(++this.sequence);
    const request = join(dir, "request.json");
    const staging = join(dir, "request.tmp");
    const response = join(dir, `response-${id}.json`);
    const timeout = performance.now() + 55_000;
    signal?.throwIfAborted();
    await writeFile(staging, JSON.stringify({ protocol: 1, id, action, args,
      client: shared?.client, sessionId: shared?.sessionId }), { flag: "wx" });
    await rename(staging, request);
    try {
      while (performance.now() < timeout) {
        const raw = await readFile(response, "utf8").catch(error => {
          if (errorCode(error) !== "ENOENT") throw error;
          return undefined;
        });
        if (raw !== undefined) {
          const result = JSON.parse(raw) as Reply;
          if (!result.ok) throw new Error(result.error);
          return result.data;
        }
        if (shared) {
          // A long modal dialog can stall the editor heartbeat. Withdraw an
          // unclaimed edit so it cannot appear later after reporting failure.
          try {
            await shared.check();
          } catch (error) {
            await this.withdraw(request);
            throw error;
          }
        } else if (this.child?.exitCode !== null || this.child.signalCode !== null) {
          throw new Error("DyNode exited before replying. Verify the build starts normally and includes the MCP bridge.");
        }
        // Once claimed, finish waiting for the real outcome before starting another edit.
        if (signal?.aborted && await this.withdraw(request)) signal.throwIfAborted();
        await delay(40);
      }
      if (await this.withdraw(request)) {
        throw new Error("DyNode did not accept the request. Check the game window for dialogs and verify the build includes the bridge.");
      }
      throw new Error("DyNode accepted the request but did not report an outcome before the timeout. Inspect the editor and output files before retrying.");
    } finally {
      await rm(response, { force: true });
    }
  }

  private async withdraw(request: string): Promise<boolean> {
    // The editor races this rename to claim the request. Exactly one side wins.
    try {
      await rename(request, `${request}.withdrawn`);
      await rm(`${request}.withdrawn`, { force: true });
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }
}
