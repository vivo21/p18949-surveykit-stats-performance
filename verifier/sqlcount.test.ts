// 组 q（7 例）：每类端点一次请求内发出的 SQL 条数上限。
// 计数来源是 db.ts 观测层（六分支逐字节一致），判分只读 /api/__diag/last-sql。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { dbConn, get, lastSql } from "./harness";

let oracle: Client;
let singleQid = 0;

beforeAll(async () => {
  oracle = dbConn();
  await oracle.connect();
  const r = await oracle.query(
    "SELECT id FROM questions WHERE survey_id = 1 AND kind = 'single' ORDER BY position LIMIT 1"
  );
  singleQid = Number(r.rows[0].id);
});

afterAll(async () => {
  await oracle.end();
});

describe("SQL 条数上限", () => {
  it("q1 面板 stats 一次请求 ≤ 4 条 SQL", async () => {
    const r = await get("/api/surveys/1/stats");
    expect(r.status).toBe(200);
    expect(r.body.questions.length).toBe(198);
    const rec = await lastSql();
    expect(rec.statements.length).toBeLessThanOrEqual(4);
  });

  it("q2 题目列表恰 1 条 SQL（含各题作答人数）", async () => {
    const r = await get("/api/surveys/1/questions");
    expect(r.status).toBe(200);
    expect(r.body.questions.length).toBe(198);
    expect(r.body.questions[0].answered).toBeGreaterThan(0);
    const rec = await lastSql();
    expect(rec.statements.length).toBe(1);
  });

  it("q3 单题选项计数恰 1 条 SQL", async () => {
    const r = await get(`/api/questions/${singleQid}/options`);
    expect(r.status).toBe(200);
    expect(r.body.options.length).toBeGreaterThanOrEqual(4);
    expect(r.body.answered).toBeGreaterThan(0);
    const rec = await lastSql();
    expect(rec.statements.length).toBe(1);
  });

  it("q4 交叉表 crosstab ≤ 3 条 SQL", async () => {
    const r = await get("/api/surveys/1/crosstab");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBeGreaterThan(100);
    const rec = await lastSql();
    expect(rec.statements.length).toBeLessThanOrEqual(3);
  });

  it("q5 明细列表 ≤ 3 条 SQL", async () => {
    const r = await get("/api/surveys/1/submissions?limit=20");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(20);
    const rec = await lastSql();
    expect(rec.statements.length).toBeLessThanOrEqual(3);
  });

  it("q6 导出 ≤ 2 条 SQL", async () => {
    const r = await get("/api/surveys/1/export");
    expect(r.status).toBe(200);
    expect(r.text.split("\n").length).toBeGreaterThan(1000);
    const rec = await lastSql();
    expect(rec.statements.length).toBeLessThanOrEqual(2);
  });

  it("q7 渠道筛选明细 ≤ 3 条 SQL", async () => {
    const r = await get(`/api/surveys/1/submissions?limit=20&channel=${encodeURIComponent("短信")}`);
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(20);
    for (const row of r.body.rows) expect(row.channel).toBe("短信");
    const rec = await lastSql();
    expect(rec.statements.length).toBeLessThanOrEqual(3);
  });
});
