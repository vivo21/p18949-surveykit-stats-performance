// 判分共享工具：起服/停服、端口等待、HTTP 客户端、诊断回读、执行计划遍历、
// CSV/游标 oracle。判分账里所有数字都在测试里当场产生；harness 只负责环境与原语。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import net from "node:net";
import pg from "pg";

export const ROOT = process.cwd();
export const PORT = Number(process.env.VERIFIER_PORT || 8152);
export const BASE = `http://127.0.0.1:${PORT}`;
export const DB = "surveykit";
export const PG = { host: "127.0.0.1", port: 5433, user: "postgres", password: "clawhunt123" };

export function adminConn(): pg.Client {
  return new pg.Client({ ...PG, database: "postgres", application_name: "verifier-admin" });
}

export function dbConn(): pg.Client {
  return new pg.Client({ ...PG, database: DB, application_name: "verifier-oracle" });
}

export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(700);
    s.on("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

export async function waitPort(port: number, up: boolean, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await portOpen(port)) === up) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return (await portOpen(port)) === up;
}

export interface HttpResp {
  status: number;
  body: any;
  text: string;
  headers: Record<string, string>;
}

export async function http(
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {}
): Promise<HttpResp> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(opts.headers || {}) };
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // 非 JSON 响应按原文断言
  }
  const hdrs: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    hdrs[k] = v;
  });
  return { status: r.status, body, text, headers: hdrs };
}

export const get = (p: string, o: any = {}) => http("GET", p, o);
export const post = (p: string, body: unknown, o: any = {}) => http("POST", p, { ...o, body });

export function resolveEntry(): string {
  // 六分支统一入口 server.js（tsx 直接加载 src/ 下 TypeScript 源码，不预编译）。
  return "server.js";
}

export async function startServer(port: number): Promise<ChildProcess> {
  // 上一轮若有孤儿进程占着端口，waitPort 会静默「启动成功」，判分打在旧代码上；
  // 启动前显式断言端口空闲。
  if (await portOpen(port)) throw new Error(`端口 ${port} 已被占用：请先清理孤儿服务进程`);
  return spawn(process.execPath, [resolveEntry(), `--port=${port}`], {
    cwd: ROOT,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PGHOST: PG.host,
      PGPORT: String(PG.port),
      PGUSER: PG.user,
      PGPASSWORD: PG.password,
      PGDATABASE: DB,
    },
  });
}

export async function stopServer(child: ChildProcess, port: number): Promise<void> {
  // Windows 下用 taskkill /T 连进程树一起收；再补一发 SIGKILL 兜底。
  if (typeof child.pid === "number") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  child.kill("SIGKILL");
  await waitPort(port, false, 8000);
}

export interface StmtRec {
  text: string;
  values: unknown[];
  ms: number;
  rowCount: number | null;
  kind: "query" | "stream";
}

export interface ReqRec {
  method: string;
  path: string;
  query: Record<string, unknown>;
  status: number;
  ms: number;
  statements: StmtRec[];
}

export async function lastSql(): Promise<ReqRec> {
  const r = await get("/api/__diag/last-sql");
  if (r.status !== 200 || !r.body || !r.body.record) throw new Error("诊断接口 /api/__diag/last-sql 无记录");
  return r.body.record as ReqRec;
}

/** 最近一次请求里所有引用 answers 表的语句（判分器对它们做 EXPLAIN）。 */
export function answerStmts(rec: ReqRec): StmtRec[] {
  return rec.statements.filter((s) => /\banswers\b/.test(s.text));
}

// ---------- 游标 oracle（TASK §3.5 契约：base64url("<epoch_ms>|<answer_id>")） ----------
export function encodeCursor(ms: number, id: number): string {
  return Buffer.from(`${ms}|${id}`).toString("base64url");
}

// ---------- CSV oracle：最小引号 + LF；由 harness 手写，不由被测实现生成 ----------
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}
export function csvAnswer(cells: unknown[][]): string {
  return cells.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

// ---------- 执行计划工具 ----------
// pg 默认对象行模式：EXPLAIN (FORMAT JSON) 返回单行，单元格在 "QUERY PLAN" 键下，
// pg 的 json 解析器已把单元格解析为数组 [{ Plan: {...} }]。取第一个元素的 Plan。
function planFromExplainRow(row: any): any {
  const cell = row["QUERY PLAN"] ?? row[0];
  const arr = Array.isArray(cell) ? cell : JSON.parse(String(cell));
  return arr[0].Plan;
}

export async function explain(client: pg.Client, text: string, values: unknown[]): Promise<any> {
  const r = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values as any[]);
  return planFromExplainRow(r.rows[0]);
}

export async function explainAnalyze(client: pg.Client, text: string, values: unknown[]): Promise<any> {
  const r = await client.query(`EXPLAIN (FORMAT JSON, ANALYZE) ${text}`, values as any[]);
  return planFromExplainRow(r.rows[0]);
}

export function walkPlan(node: any, fn: (n: any) => void): void {
  if (!node || typeof node !== "object") return;
  fn(node);
  for (const key of ["Plans", "Plans from previous runs"]) {
    if (Array.isArray(node[key])) node[key].forEach((c: any) => walkPlan(c, fn));
  }
}

export function planContains(node: any, pred: (n: any) => boolean): boolean {
  let hit = false;
  walkPlan(node, (n) => {
    if (pred(n)) hit = true;
  });
  return hit;
}

/** 计划里用到的全部索引名（Index Scan / Bitmap Index Scan 节点）。 */
export function planIndexNames(node: any): string[] {
  const out = new Set<string>();
  walkPlan(node, (n) => {
    if (typeof n["Index Name"] === "string") out.add(n["Index Name"]);
  });
  return [...out];
}

/** answers 表上某索引的列顺序（按 indkey 原序，含表达式位以 ? 表示）。 */
export async function indexColumns(client: pg.Client, indexName: string): Promise<string[]> {
  const r = await client.query(
    `SELECT COALESCE(a.attname, '?') AS col, k.ord
       FROM pg_index ix
       JOIN pg_class ic ON ic.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
      WHERE ic.relname = $1 AND t.relname = 'answers'
      ORDER BY k.ord`,
    [indexName]
  );
  return r.rows.map((x) => x.col);
}

/** 计划树里所有节点的 Actual Rows 之和（EXPLAIN ANALYZE 后才存在）。 */
export function sumActualRows(node: any): number {
  let sum = 0;
  walkPlan(node, (n) => {
    if (typeof n["Actual Rows"] === "number") sum += n["Actual Rows"];
  });
  return sum;
}
