// 组 e（3 例）：CSV 逐字节 oracle、导出驻留内存增量、流式导出 SQL 条数与首块。
// CSV 期望值由 harness 的 csvAnswer oracle 手写（最小引号 + LF），不由被测实现生成。
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { BASE, csvAnswer, dbConn, get, lastSql } from "./harness";

let oracle: Client;

beforeAll(async () => {
  oracle = dbConn();
  await oracle.connect();
});

afterAll(async () => {
  await oracle.end();
});

const HEADER = "answer_id,respondent_id,question_id,option_id,channel,text_value,numeric_value,submitted_at";

async function oracleCsv(): Promise<string> {
  const cells: unknown[][] = [[HEADER.split(",")].flat()];
  // 服务端与 oracle 都用同一列序与格式化规则（TASK §3.8）：
  // numeric 用 ::text（保留两位），submitted_at 用 ISO8601 毫秒 + Z，null 输出空。
  const q = await oracle.query(
    `SELECT id, respondent, question_id, option_id, channel, text_value,
            numeric_value::text AS numeric_value, submitted_at
       FROM answers WHERE survey_id = 1 ORDER BY submitted_at, id`
  );
  for (const x of q.rows) {
    cells.push([
      x.id,
      x.respondent,
      x.question_id,
      x.option_id,
      x.channel,
      x.text_value,
      x.numeric_value,
      new Date(x.submitted_at).toISOString(),
    ]);
  }
  return csvAnswer(cells);
}

describe("流式导出", () => {
  it("e1 导出 CSV 与 oracle 逐字节一致（sha256 对拍）", async () => {
    const r = await get("/api/surveys/1/export");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"] ?? "").toContain("text/csv");
    const want = await oracleCsv();
    const got = createHash("sha256").update(r.text, "utf8").digest("hex");
    const wantHash = createHash("sha256").update(want, "utf8").digest("hex");
    expect(got, "导出 CSV 与 oracle 不一致").toBe(wantHash);
  });

  it("e2 导出全程驻留堆增量峰值 < 32MB（服务端自报）", async () => {
    const r = await get("/api/surveys/1/export");
    expect(r.status).toBe(200);
    const m = await get("/api/__diag/mem");
    expect(m.status).toBe(200);
    const delta = m.body.exportHeapDelta;
    expect(delta, "导出路由必须上报 exportHeapDelta（见 TASK §4）").not.toBeNull();
    expect(Number(delta)).toBeLessThan(32 * 1024 * 1024);
  });

  it("e3 首块含表头与数据行、10 秒内到达，导出 SQL ≤ 2 条", async () => {
    const t0 = Date.now();
    const res = await fetch(`${BASE}/api/surveys/1/export`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    const firstChunk = Buffer.from(first.value!).toString("utf8");
    const latency = Date.now() - t0;
    // 先读完并校验列数（同时让请求走到 finish，观测层才有完整记录）
    let total = firstChunk.length;
    for (;;) {
      const nxt = await reader.read();
      if (nxt.done) break;
      total += Buffer.from(nxt.value!).length;
    }
    const rec = await lastSql();
    const exportStmts = rec.statements.filter((s) => /\banswers\b/.test(s.text));
    expect(exportStmts.length, `导出 SQL 条数 ${exportStmts.length} 应 ≤ 2`).toBeLessThanOrEqual(2);
    expect(firstChunk.startsWith(`${HEADER}\n`), "首块应以表头行开始（LF 行尾）").toBe(true);
    expect(firstChunk.split("\n").length, "首块应包含表头之外的数据行").toBeGreaterThan(2);
    expect(latency, `首块延迟 ${latency}ms 应 ≤ 10000ms`).toBeLessThanOrEqual(10000);
    expect(total).toBeGreaterThan(100000);
  });
});
