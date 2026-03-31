import { pino } from "pino";
import { initializeDatabase } from "./database.ts";
import { startWhatsAppConnection, type WhatsAppSocket } from "./whatsapp.ts";
import { startMcpServer } from "./mcp.ts";
import path from "node:path";

const dataDir = process.env.WHATSAPP_MCP_DATA_DIR || path.join(import.meta.dirname, "..");

const waLogger = pino(
  { level: process.env.LOG_LEVEL || "info", timestamp: pino.stdTimeFunctions.isoTime },
  pino.destination(path.join(dataDir, "wa-logs.txt")),
);

const mcpLogger = pino(
  { level: process.env.LOG_LEVEL || "info", timestamp: pino.stdTimeFunctions.isoTime },
  pino.destination(path.join(dataDir, "mcp-logs.txt")),
);

async function main(): Promise<void> {
  mcpLogger.info("Starting WhatsApp MCP Server...");

  let whatsappSocket: WhatsAppSocket | null = null;

  try {
    mcpLogger.info("Initializing database...");
    initializeDatabase();

    mcpLogger.info("Connecting to WhatsApp...");
    whatsappSocket = await startWhatsAppConnection(waLogger);
    mcpLogger.info("WhatsApp connection initiated.");
  } catch (error: any) {
    mcpLogger.fatal({ error }, "Failed during initialization");
    process.exit(1);
  }

  try {
    mcpLogger.info("Starting MCP server...");
    await startMcpServer(whatsappSocket, mcpLogger, waLogger);
    mcpLogger.info("MCP server running.");
  } catch (error: any) {
    mcpLogger.fatal({ error }, "Failed to start MCP server");
    process.exit(1);
  }
}

function shutdown(signal: string): void {
  mcpLogger.info(`Received ${signal}. Shutting down...`);
  waLogger.flush();
  mcpLogger.flush();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

main().catch((error) => {
  mcpLogger.fatal({ error }, "Unhandled error during startup");
  waLogger.flush();
  mcpLogger.flush();
  process.exit(1);
});
