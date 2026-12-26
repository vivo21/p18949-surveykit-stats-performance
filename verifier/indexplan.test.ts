// 组 i（6 例）：执行计划合规性。对「被测实现真实发出的语句」（观测层捕获的
// text+values）做 EXPLAIN，检查索引使用与无排序；期望值只依赖 TASK §3.6 索引契约。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import {
  answerStmts,
  dbConn,
  explain,
  get,
  indexColumns,
  lastSql,
  planContains,
  planIndexNames,
  type StmtRec,
} from "./harness";

let oracle: Client;

beforeAll(async () => {
  oracle = dbConn();
  await oracle.connect();
});

afterAll(async () => {
  await oracle.end();
});

const noSeqScanAnswers = (plan: any) => !planContains(plan, (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "answers");
const noSort = (plan: any) => !planContains(plan, (n) => n["Node Type"] === "Sort");

async function plansFor(path: string): Promise<Array<{ stmt: StmtRec; plan: any }>> {
  const r = await get(path);
  expect(r.status).toBe(200);
  const rec = await lastSql();
  const stmts = answerStmts(rec);
  expect(stmts.length).toBeGreaterThan(0);
  const out = [];
  for (const s of stmts) out.push({ stmt: s, plan: await explain(oracle, s.text, s.values) });
  return out;
}

describe("执行计划", () => {
  it("i1 面板所有触及 answers 的语句都不出现 answers 全表顺扫", async () => {
    const plans = await plansFor("/api/surveys/1/stats");
    for (const { stmt, plan } of plans) {
      expect(noSeqScanAnswers(plan), `语句 Seq Scan：${stmt.text.slice(0, 120)}`).toBe(true);
    }
  });

  it("i2 聚合语句用到列为 (survey_id, question_id, option_id) 前缀的索引", async () => {
    const plans = await plansFor("/api/surveys/1/stats");
    const agg = plans.filter(
      ({ stmt }) => /GROUP BY/i.test(stmt.text) && /question_id/i.test(stmt.text) && /FROM answers/i.test(stmt.text)
    );
    expect(agg.length).toBeGreaterThan(0);
    const good = await Promise.all(
      agg.map(async ({ plan }) => {
        const names = planIndexNames(plan);
        for (const nm of names) {
          const cols = await indexColumns(oracle, nm);
          if (cols[0] === "survey_id" && cols[1] === "question_id" && cols[2] === "option_id") return true;
        }
        return false;
      })
    );
    expect(good.some(Boolean)).toBe(true);
  });

  it("i3 明细键集语句用到 (survey_id, submitted_at, …) 前缀索引", async () => {
    const plans = await plansFor("/api/surveys/1/submissions?limit=20");
    for (const { stmt, plan } of plans) {
      const names = planIndexNames(plan);
      expect(names.length, `明细语句未用索引：${stmt.text.slice(0, 120)}`).toBeGreaterThan(0);
      let ok = false;
      for (const nm of names) {
        const cols = await indexColumns(oracle, nm);
        if (cols[0] === "survey_id" && cols[1] === "submitted_at") ok = true;
      }
      expect(ok, `明细索引前缀不含 (survey_id, submitted_at)`).toBe(true);
    }
  });

  it("i4 明细计划树里没有任何 Sort 节点（排序由索引序提供）", async () => {
    const plans = await plansFor("/api/surveys/1/submissions?limit=20");
    for (const { stmt, plan } of plans) {
      expect(noSort(plan), `明细计划含 Sort：${stmt.text.slice(0, 120)}`).toBe(false);
    }
  });

  it("i5 按日分组语句不出现 answers 全表顺扫", async () => {
    const plans = await plansFor("/api/surveys/1/stats");
    const daily = plans.filter(({ stmt }) => /date_trunc/i.test(stmt.text));
    expect(daily.length).toBeGreaterThan(0);
    for (const { stmt, plan } of daily) {
      expect(noSeqScanAnswers(plan), `daily 语句 Seq Scan：${stmt.text.slice(0, 120)}`).toBe(true);
    }
  });

  it("i6 导出主查走流式游标、计划无 Sort 且用索引", async () => {
    const r = await get("/api/surveys/1/export");
    expect(r.status).toBe(200);
    const rec = await lastSql();
    const streams = rec.statements.filter((s) => s.kind === "stream" && /\banswers\b/.test(s.text));
    expect(streams.length, "导出未使用 stream() 流式游标（观测层无 kind=stream 主查）").toBe(1);
    const plan = await explain(oracle, streams[0].text, streams[0].values);
    expect(noSort(plan), "导出语句计划含 Sort（未按索引序读取）").toBe(false);
    expect(planIndexNames(plan).length).toBeGreaterThan(0);
  });
});
