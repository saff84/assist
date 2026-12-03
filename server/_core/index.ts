import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { parse as parseCookie } from "cookie";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerUploadRoutes } from "../uploadRouter";
import { registerFaqImageRoutes } from "../faqImageRoutes";
import { registerWidgetRoutes } from "../widgetRoutes";
import { registerCompanyRoutes } from "../companyRoutes";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { initializeDatabase } from "../initDatabase";
import { widgetCorsMiddleware } from "./widgetCors";
import { startSanextKnowledgeSyncScheduler } from "../sanextKnowledgeSync";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  // Initialize database schema and default admin
  await initializeDatabase();

  const app = express();
  const server = createServer(app);
  app.disable("x-powered-by");
  if (process.env.TRUST_PROXY === "true") {
    app.set("trust proxy", 1);
  }
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.use(["/api/trpc", "/api/company", "/api/documents", "/api/widget"], (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ limit: "2mb", extended: true }));
  app.use((req, _res, next) => {
    req.cookies = parseCookie(req.headers.cookie || "");
    next();
  });
  app.get("/healthz", (_req, res) => {
    res.status(200).json({
      ok: true,
      service: "ai_knowledge_assistant",
      ts: Date.now(),
    });
  });
  app.use(widgetCorsMiddleware);
  registerWidgetRoutes(app);
  // File upload routes
  registerUploadRoutes(app);
  registerFaqImageRoutes(app);
  registerCompanyRoutes(app);
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port =
    process.env.NODE_ENV === "production"
      ? preferredPort
      : await findAvailablePort(preferredPort);

  if (process.env.NODE_ENV !== "production" && port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, "0.0.0.0", () => {
    console.log(`Server running on 0.0.0.0:${port}`);
    startSanextKnowledgeSyncScheduler();
  });
}

startServer().catch(error => { console.error(error); process.exitCode = 1; });
