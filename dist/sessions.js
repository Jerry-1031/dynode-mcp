import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
// Local, per-Windows-user invitations. Never accept an IPC path from a tool call.
const root = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "DyNode-MCP");
const idPattern = /^[0-9A-Z]{20}$/;
const lost = "The shared chart disconnected. Inspect the chart before retrying an edit. Use dynode_detach to return to independent mode.";
async function active(dir) {
    const alive = await lstat(join(dir, "alive")).catch(() => undefined);
    return !!alive?.isFile() && Date.now() - alive.mtimeMs < 20_000;
}
async function inspect(sessionId) {
    if (!root || !idPattern.test(sessionId))
        return;
    const dir = join(root, sessionId);
    try {
        if (!(await lstat(dir)).isDirectory() || !await active(dir))
            return;
        if (await lstat(join(dir, "ended")).catch(() => undefined))
            return;
        const manifest = join(dir, "session.json");
        const info = await lstat(manifest);
        if (!info.isFile() || info.size > 16384)
            return;
        const data = JSON.parse(await readFile(manifest, "utf8"));
        if (data.protocol !== 1 || data.sessionId !== sessionId)
            return;
        const busy = !!await lstat(join(dir, "owner")).catch(() => undefined);
        return { sessionId, title: String(data.title ?? "").slice(0, 256), busy };
    }
    catch {
        return; // The invitation can disappear while listing.
    }
}
export async function listSessions() {
    if (!root)
        return [];
    const entries = await readdir(root, { withFileTypes: true }).catch((err) => {
        if (err.code === "ENOENT")
            return [];
        throw err;
    });
    const sessions = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !idPattern.test(entry.name))
            continue;
        const session = await inspect(entry.name);
        if (session)
            sessions.push(session);
    }
    return sessions;
}
export class SharedSession {
    sessionId;
    dir;
    client = randomUUID();
    timer;
    owner;
    constructor(sessionId, dir) {
        this.sessionId = sessionId;
        this.dir = dir;
        this.owner = join(dir, "owner");
    }
    static async claim(sessionId) {
        const info = await inspect(sessionId);
        if (!root || !info)
            throw new Error("Session unavailable. Run .mcp start in the intended DyNode window and list sessions again.");
        const session = new SharedSession(sessionId, join(root, sessionId));
        try {
            // An exclusive claim also arbitrates between separate MCP server processes.
            await writeFile(session.owner, session.client, { flag: "wx" });
        }
        catch (error) {
            if (error.code === "EEXIST")
                throw new Error("Another MCP client already claimed this window.");
            throw error;
        }
        session.timer = setInterval(() => {
            void session.check().then(() => writeFile(join(session.dir, "pulse"), "1", { flag: "wx" }))
                .catch((error) => {
                if (error.code !== "EEXIST")
                    clearInterval(session.timer);
            });
        }, 5000).unref();
        return session;
    }
    async check() {
        if (!await active(this.dir) || await readFile(this.owner, "utf8").catch(() => "") !== this.client)
            throw new Error(lost);
    }
    async release() {
        clearInterval(this.timer);
        // Keep the exclusive owner file until the editor revokes this invitation.
        // Otherwise another client could claim it in the frame before disconnection.
        if (await readFile(this.owner, "utf8").catch(() => "") === this.client) {
            await writeFile(join(this.dir, "ended"), "1", { flag: "wx" }).catch((err) => {
                if (err.code !== "EEXIST" && err.code !== "ENOENT")
                    throw err;
            });
        }
    }
}
