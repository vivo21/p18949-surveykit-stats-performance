// HTTP 装配：请求计量中间件 + 诊断路由 + 业务路由。六分支逐字节一致。
import express from "express";
import { diagRouter, requestMeter } from "./db";
import { apiRouter } from "./api";

export function startServer(argv: string[]): void {
  const portArg = argv.find((a) => a.startsWith("--port="));
  const port = Number(portArg ? portArg.slice("--port=".length) : 8152);
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(requestMeter());
  app.get("/api/__healthz", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/api/__diag", diagRouter());
  app.use("/api", apiRouter());
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });
  app.listen(port, "127.0.0.1", () => {
    console.log(`surveykit server listening on 127.0.0.1:${port}`);
  });
}
