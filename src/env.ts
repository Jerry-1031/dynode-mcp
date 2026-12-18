import { loadEnvFile } from "node:process";

// MCP clients may launch the server from an unrelated working directory.
try {
  loadEnvFile(new URL("../.env", import.meta.url));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
