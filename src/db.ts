// src/db.ts —— 连接池、SQL 计数观测层与诊断路由（六分支逐字节一致，做题时不得修改计数口径）。
// 判分依据：所有业务 SQL 必须经 query() / stream() / withTransaction() 执行；
// 观测层把「一次请求内发出的 SQL 语句」记录进 AsyncLocalStorage，
// 请求结束后写入环形缓冲，GET /api/__diag/last-sql 可回读最近一次非诊断请求。
import { AsyncLocalStorage } from "node:async_hooks";
import express from "express";
import pg from "pg";
import Cursor from "pg-cursor";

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

const store = new AsyncLocalStorage<{ statements: StmtRec[] }>();
const RECENT: ReqRec[] = [];
const RECENT_MAX = 20;

// 导出路由自报的驻留内存增量（契约见 TASK §4）：导出处理期间每 50ms 采样一次
// process.memoryUsage().heapUsed，导出循环结束后补采一次，上报 max−min；
// GET /api/__diag/mem 以 exportHeapDelta 字段暴露。用区间峰值差而非首尾两点差：
// 首尾两点差会被「进入路由时尚未回收的旧垃圾」抬高起点而失真（实测可漏报）。
// 任何流式实现只要导出期间不整表驻留，该值应在个位数 MB；30 万行全量拼接实测 ≈46MB。
export const diagState = { exportHeapDelta: null as number | null };

export function lastRequest(): ReqRec | null {
  return RECENT.length ? RECENT[RECENT.length - 1] : null;
}

export const pool = new pg.Pool({
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5433),
  user: process.env.PGUSER || "postgres",
  password: process.env.PGPASSWORD || "clawhunt123",
  database: process.env.PGDATABASE || "surveykit",
  max: 10,
  idleTimeoutMillis: 30000,
});

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function toJsonValues(values: unknown[]): unknown[] {
  return values.map((v) => (v instanceof Date ? v.toISOString() : v));
}

export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  values: unknown[] = []
): Promise<pg.QueryResult<T>> {
  const t0 = performance.now();
  try {
    const res = await pool.query<T>(text, values as any[]);
    store.getStore()?.statements.push({
      text,
      values: toJsonValues(values),
      ms: round(performance.now() - t0),
      rowCount: res.rowCount,
      kind: "query",
    });
    return res;
  } catch (e) {
    store.getStore()?.statements.push({
      text,
      values: toJsonValues(values),
      ms: round(performance.now() - t0),
      rowCount: null,
      kind: "query",
    });
    throw e;
  }
}

/**
 * 流式读取：pg-cursor 分批 fetch，观测层按「一条主查语句」（kind=stream）计 1 条，
 * 不把游标内部每批 fetch 重复计数。onBatch 收到行数组（rowMode=array，列序与 SELECT 一致）。
 */
export async function stream(
  sql: string,
  values: unknown[],
  batchSize: number,
  onBatch: (rows: any[][]) => Promise<void> | void
): Promise<number> {
  const t0 = performance.now();
  const client = await pool.connect();
  let cursor: Cursor | null = null;
  try {
    cursor = client.query(new Cursor(sql, values as any[], { rowMode: "array" }) as any) as unknown as Cursor;
    let total = 0;
    for (;;) {
      const rows = (await cursor.read(batchSize)) as any[][];
      if (rows.length === 0) break;
      total += rows.length;
      await onBatch(rows);
    }
    await cursor.close();
    store.getStore()?.statements.push({
      text: sql,
      values: toJsonValues(values),
      ms: round(performance.now() - t0),
      rowCount: total,
      kind: "stream",
    });
    client.release();
    return total;
  } catch (e) {
    try {
      if (cursor) await cursor.close();
    } catch {
      // 游标关闭失败时直接销毁连接
    }
    client.release(true);
    throw e;
  }
}

export async function withTransaction<T>(
  fn: (tx: { query: typeof query }) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  const txQuery = async <R extends pg.QueryResultRow = any>(
    text: string,
    values: unknown[] = []
  ): Promise<pg.QueryResult<R>> => {
    const t0 = performance.now();
    try {
      const res = await client.query<R>(text, values as any[]);
      store.getStore()?.statements.push({
        text,
        values: toJsonValues(values),
        ms: round(performance.now() - t0),
        rowCount: res.rowCount,
        kind: "query",
      });
      return res;
    } catch (e) {
      store.getStore()?.statements.push({
        text,
        values: toJsonValues(values),
        ms: round(performance.now() - t0),
        rowCount: null,
        kind: "query",
      });
      throw e;
    }
  };
  try {
    await client.query("BEGIN");
    const out = await fn({ query: txQuery as unknown as typeof query });
    await client.query("COMMIT");
    return out;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // 回滚失败不掩盖原始异常
    }
    throw e;
  } finally {
    client.release();
  }
}

export function requestMeter(): express.RequestHandler {
  return (req, res, next) => {
    const rec: ReqRec = {
      method: req.method,
      path: req.path,
      query: { ...(req.query as Record<string, unknown>) },
      status: 200,
      ms: 0,
      statements: [],
    };
    const t0 = performance.now();
    store.run({ statements: rec.statements }, () => {
      res.on("finish", () => {
        rec.status = res.statusCode;
        rec.ms = round(performance.now() - t0);
        if (!req.path.startsWith("/api/__diag")) {
          RECENT.push(rec);
          if (RECENT.length > RECENT_MAX) RECENT.shift();
        }
      });
      next();
    });
  };
}

export function diagRouter(): express.Router {
  const r = express.Router();
  r.get("/last-sql", (_req, res) => {
    res.json({ record: lastRequest() });
  });
  r.get("/mem", (_req, res) => {
    const m = process.memoryUsage();
    res.json({
      rss: m.rss,
      heapUsed: m.heapUsed,
      heapTotal: m.heapTotal,
      external: m.external,
      arrayBuffers: m.arrayBuffers,
      exportHeapDelta: diagState.exportHeapDelta,
    });
  });
  r.get("/ping", async (_req, res) => {
    const out = await query<{ one: number }>("SELECT 1 AS one");
    const s = store.getStore();
    res.json({ ok: true, one: out.rows[0].one, count: s ? s.statements.length : -1 });
  });
  return r;
}
