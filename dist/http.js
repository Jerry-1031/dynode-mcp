import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
export function serveHttp(createMcpServer) {
    const host = process.env.DYNODE_HTTP_HOST ?? "127.0.0.1";
    const port = process.env.DYNODE_HTTP_PORT ?? "8787";
    const token = process.env.DYNODE_HTTP_TOKEN;
    if (!token || !/^[A-Za-z0-9._~+/-]{32,}=*$/.test(token)) {
        throw new Error("Set DYNODE_HTTP_TOKEN to a random bearer token of at least 32 characters.");
    }
    if (!/^\d+$/.test(port) || Number(port) > 65535)
        throw new Error("Invalid DYNODE_HTTP_PORT");
    const expected = Buffer.from(`Bearer ${token}`);
    const sessions = new Map();
    async function handle(req, res) {
        if (req.url !== "/mcp")
            return res.writeHead(404).end();
        // This endpoint is for native clients only. Reject browser origins.
        if (req.headers.origin !== undefined)
            return res.writeHead(403).end();
        const auth = Buffer.from(req.headers.authorization ?? "");
        if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
            return res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
        }
        const id = req.headers["mcp-session-id"];
        if (id !== undefined) {
            const session = typeof id === "string" && sessions.get(id);
            if (!session)
                return res.writeHead(404).end();
            session.lastUsed = Date.now();
            return session.transport.handleRequest(req, res);
        }
        if (req.method !== "POST")
            return res.writeHead(400).end();
        // The SDK validates initialize before registering the new editor session.
        const transport = new NodeStreamableHTTPServerTransport({
            sessionIdGenerator: randomUUID,
            onsessioninitialized(id) { sessions.set(id, { transport, lastUsed: Date.now() }); },
            onsessionclosed(id) { sessions.delete(id); },
        });
        const server = createMcpServer();
        await server.connect(transport);
        try {
            await transport.handleRequest(req, res);
        }
        finally {
            if (!transport.sessionId)
                await server.close();
        }
    }
    // Clients can disappear without sending DELETE. Leave their GUI windows open for manual saves.
    setInterval(() => {
        for (const [id, session] of sessions) {
            if (Date.now() - session.lastUsed < 3600_000)
                continue;
            sessions.delete(id);
            void session.transport.close().catch(console.error);
        }
    }, 60_000).unref();
    const http = createServer((req, res) => {
        handle(req, res).catch(error => {
            console.error(error);
            if (res.headersSent)
                res.destroy();
            else
                res.writeHead(500).end();
        });
    });
    http.listen(Number(port), host, () => {
        const address = http.address();
        if (address && typeof address !== "string")
            console.error(`DyNode MCP listening on ${host}:${address.port}/mcp`);
    });
}
