// 组 p（4 例）：键集分页正确性与深翻页不退化。
// oracle 直接用 SQL OFFSET 取同样的页，比对主键序列；游标编码按 TASK §3.5。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { dbConn, encodeCursor, explainAnalyze, get, lastSql, sumActualRows } from "./harness";

let oracle: Client;

beforeAll(async () => {
  oracle = dbConn();
  await oracle.connect();
});

afterAll(async () => {
  await oracle.end();
});

async function oracleIds(offset: number, limit: number): Promise<number[]> {
  const r = await oracle.query(
    "SELECT id FROM answers WHERE survey_id = 1 ORDER BY submitted_at, id LIMIT $1 OFFSET $2",
    [limit, offset]
  );
  return r.rows.map((x) => Number(x.id));
}

describe("键集分页", () => {
  it("p1 连续 60 页游标遍历与 SQL OFFSET 逐页一致，且游标符合编码契约", async () => {
    let after: string | null = null;
    for (let page = 0; page < 60; page++) {
      const url = `/api/surveys/1/submissions?limit=20${after ? `&after=${encodeURIComponent(after)}` : ""}`;
      const r = await get(url);
      expect(r.status, `第 ${page + 1} 页请求失败`).toBe(200);
      const want = await oracleIds(page * 20, 20);
      expect(r.body.rows.map((x: any) => x.id), `第 ${page + 1} 页主键序列`).toEqual(want);
      expect(r.body.hasMore).toBe(true);
      after = r.body.nextCursor;
      expect(after, `第 ${page + 1} 页应给出 nextCursor`).toBeTruthy();
    }
    const decoded = Buffer.from(after!, "base64url").toString("utf-8");
    expect(decoded, "游标须为 base64url(\"epoch_ms|answer_id\")").toMatch(/^\d+\|\d+$/);
  });

  it("p2 第 60 页语句条数与首页一致，且 EXPLAIN ANALYZE 实读行数 ≤ 65", async () => {
    const r1 = await get("/api/surveys/1/submissions?limit=20");
    expect(r1.status).toBe(200);
    const rec1 = await lastSql();

    const anchor = await oracle.query(
      "SELECT submitted_at, id FROM answers WHERE survey_id = 1 ORDER BY submitted_at, id LIMIT 1 OFFSET 1180"
    );
    const cur = encodeCursor(new Date(anchor.rows[0].submitted_at).getTime(), Number(anchor.rows[0].id));
    const r60 = await get(`/api/surveys/1/submissions?limit=20&after=${encodeURIComponent(cur)}`);
    expect(r60.status).toBe(200);
    expect(r60.body.rows.length).toBe(20);
    const rec60 = await lastSql();
    expect(rec60.statements.length, "深页与首页 SQL 条数应一致").toBe(rec1.statements.length);

    const pageStmts = rec60.statements.filter((s) => /FROM answers/i.test(s.text) && /LIMIT/i.test(s.text));
    expect(pageStmts.length).toBeGreaterThanOrEqual(1);
    let totalRowsRead = 0;
    for (const s of pageStmts) {
      const plan = await explainAnalyze(oracle, s.text, s.values);
      totalRowsRead += sumActualRows(plan);
    }
    expect(totalRowsRead, `深页实读行数 ${totalRowsRead} 应 ≤ 65`).toBeLessThanOrEqual(65);
  });

  it("p3 游标越过末尾返回空页且 hasMore=false", async () => {
    const future = encodeCursor(4102444800000, 999999999); // 2100-01-01
    const r = await get(`/api/surveys/1/submissions?limit=20&after=${encodeURIComponent(future)}`);
    expect(r.status).toBe(200);
    expect(r.body.rows).toEqual([]);
    expect(r.body.hasMore).toBe(false);
    expect(r.body.nextCursor).toBeNull();
  });

  it("p4 非法参数拒绝：limit 越界、respondent 非数字、游标格式坏、渠道空串", async () => {
    for (const q of [
      "limit=0",
      "limit=201",
      "respondent=abc",
      "after=%21%21%21", // !!!
      `channel=${"" /* empty */}`,
    ]) {
      const r = await get(`/api/surveys/1/submissions?${q}`);
      expect(r.status, `参数 ${q} 应 422`).toBe(422);
    }
  });
});
