// 组 a（6 例）：聚合口径正确性。期望值由 oracle SQL + TASK §3.4 公式独立算出，
// 与被测实现的 SQL 写法无关；面板一次请求的 JSON 在此被逐项对拍。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { dbConn, get } from "./harness";

let oracle: Client;

interface QAgg {
  kind: string;
  answered: number;
  rows: number;
  avg: string | null;
}
const qAgg = new Map<number, QAgg>();
const optCount = new Map<number, Map<number, number>>(); // question -> option -> count
const payloadOptions = new Map<number, Array<{ oid: number }>>();
let totalDistinct = 0;
let dailyOracle: Array<{ date: string; count: number }> = [];
let multiQid = 0;
let zeroOpt: { oid: number; qid: number } | null = null;
let stats: any;

const percentOf = (count: number, answered: number): number =>
  answered > 0 ? Math.round((count / answered) * 100 * 100) / 100 : 0;

beforeAll(async () => {
  oracle = dbConn();
  await oracle.connect();

  const qa = await oracle.query(
    `SELECT q.id, q.kind,
            COUNT(DISTINCT a.respondent)::int AS answered,
            COUNT(a.id)::int AS rows,
            to_char(ROUND(AVG(a.numeric_value), 2), 'FM999999990.00') AS avg
       FROM questions q
       LEFT JOIN answers a ON a.question_id = q.id
      WHERE q.survey_id = 1
      GROUP BY q.id, q.kind`
  );
  for (const r of qa.rows) qAgg.set(Number(r.id), { kind: r.kind, answered: Number(r.answered), rows: Number(r.rows), avg: r.avg });

  const oc = await oracle.query(
    "SELECT question_id, option_id, COUNT(*)::int AS c FROM answers WHERE survey_id = 1 GROUP BY 1, 2"
  );
  for (const r of oc.rows) {
    if (!optCount.has(Number(r.question_id))) optCount.set(Number(r.question_id), new Map());
    optCount.get(Number(r.question_id))!.set(Number(r.option_id), Number(r.c));
  }

  const po = await oracle.query(
    "SELECT q.id AS qid, o.id AS oid FROM questions q JOIN options o ON o.question_id = q.id WHERE q.survey_id = 1"
  );
  for (const r of po.rows) {
    if (!payloadOptions.has(Number(r.qid))) payloadOptions.set(Number(r.qid), []);
    payloadOptions.get(Number(r.qid))!.push({ oid: Number(r.oid) });
  }

  totalDistinct = Number((await oracle.query("SELECT COUNT(DISTINCT respondent)::int AS c FROM answers WHERE survey_id = 1")).rows[0].c);

  const dl = await oracle.query(
    `SELECT to_char(date_trunc('day', submitted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d, COUNT(*)::int AS c
       FROM answers WHERE survey_id = 1 GROUP BY 1 ORDER BY 1`
  );
  dailyOracle = dl.rows.map((r) => ({ date: r.d, count: Number(r.c) }));

  const mq = await oracle.query(
    `SELECT a.question_id AS id FROM answers a JOIN questions q ON q.id = a.question_id
      WHERE a.survey_id = 1 AND q.kind = 'multi'
      GROUP BY 1 HAVING COUNT(*) > COUNT(DISTINCT a.respondent) ORDER BY 1 LIMIT 1`
  );
  multiQid = Number(mq.rows[0]?.id ?? 0);

  const zo = await oracle.query(
    `SELECT o.id AS oid, o.question_id AS qid
       FROM options o JOIN questions q ON q.id = o.question_id
       LEFT JOIN answers a ON a.option_id = o.id
      WHERE q.survey_id = 1 AND a.id IS NULL
        AND EXISTS (SELECT 1 FROM answers a2 WHERE a2.question_id = o.question_id)
      ORDER BY o.id LIMIT 1`
  );
  if (zo.rowCount) zeroOpt = { oid: Number(zo.rows[0].oid), qid: Number(zo.rows[0].qid) };

  const r = await get("/api/surveys/1/stats");
  expect(r.status).toBe(200);
  stats = r.body;
});

afterAll(async () => {
  await oracle.end();
});

describe("聚合口径", () => {
  it("a1 单选题：计数、作答人数与占比逐题对拍", () => {
    let checked = 0;
    for (const [qid, agg] of qAgg) {
      if (agg.kind !== "single" || agg.answered === 0) continue;
      const entry = stats.questions.find((x: any) => x.id === qid);
      expect(entry, `面板缺少单选题 ${qid}`).toBeTruthy();
      expect(entry.answered, `单选题 ${qid} answered`).toBe(agg.answered);
      const counts = optCount.get(qid) ?? new Map();
      for (const [oid, c] of counts) {
        if (c === 0) continue;
        const opt = entry.options.find((x: any) => x.id === oid);
        expect(opt, `单选题 ${qid} 缺选项 ${oid}`).toBeTruthy();
        expect(opt.count, `选项 ${oid} 计数`).toBe(c);
        expect(opt.percent, `选项 ${oid} 占比`).toBe(percentOf(c, agg.answered));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("a2 多选题：分母是去重人数而非选择次数；totalSubmissions 也是去重口径", () => {
    expect(multiQid, "seed 应存在行数>人数的多选题").not.toBe(0);
    const agg = qAgg.get(multiQid)!;
    const entry = stats.questions.find((x: any) => x.id === multiQid);
    expect(entry).toBeTruthy();
    expect(entry.answered, "多选题 answered 应为去重人数").toBe(agg.answered);
    const counts = optCount.get(multiQid)!;
    for (const [oid, c] of counts) {
      const opt = entry.options.find((x: any) => x.id === oid);
      expect(opt).toBeTruthy();
      expect(opt.percent, `多选题选项 ${oid} 占比分母`).toBe(percentOf(c, agg.answered));
    }
    expect(stats.totalSubmissions, "totalSubmissions 应为去重提交人数").toBe(totalDistinct);
  });

  it("a3 零计数选项必须出现且计数为 0", () => {
    expect(zeroOpt, "seed 应存在有作答题目下的零计数选项").toBeTruthy();
    const entry = stats.questions.find((x: any) => x.id === zeroOpt!.qid);
    expect(entry).toBeTruthy();
    const opt = entry.options.find((x: any) => x.id === zeroOpt!.oid);
    expect(opt, `零计数选项 ${zeroOpt!.oid} 必须出现在面板`).toBeTruthy();
    expect(opt.count).toBe(0);
    expect(opt.percent).toBe(0);
  });

  it("a4 数值题均值保留两位（字符串，恰好两位小数）", () => {
    let checked = 0;
    for (const [qid, agg] of qAgg) {
      if (agg.kind !== "numeric" || agg.avg === null) continue;
      const entry = stats.questions.find((x: any) => x.id === qid);
      expect(entry, `面板缺数值题 ${qid}`).toBeTruthy();
      expect(typeof entry.avg).toBe("string");
      expect(entry.avg, `数值题 ${qid} 均值应等于 ROUND(AVG,2) 且两位小数`).toBe(agg.avg);
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("a5 按日分组：完整覆盖全部有作答的 UTC 日且计数精确", () => {
    expect(stats.daily, "daily 数组应与 oracle 全量对拍").toEqual(dailyOracle);
  });

  it("a6 交叉表：题目×渠道为去重人数口径", async () => {
    {
      const x = await get("/api/surveys/1/crosstab");
      expect(x.status).toBe(200);
      const orc = await oracle.query(
        `SELECT a.question_id, a.channel, COUNT(DISTINCT a.respondent)::int AS c
           FROM answers a JOIN questions q ON q.id = a.question_id
          WHERE a.survey_id = 1 AND q.kind IN ('single','multi')
          GROUP BY 1, 2`
      );
      const want = new Map<number, Map<string, number>>();
      for (const row of orc.rows) {
        if (!want.has(Number(row.question_id))) want.set(Number(row.question_id), new Map());
        want.get(Number(row.question_id))!.set(row.channel, Number(row.c));
      }
      expect(x.body.rows.length, "交叉表应覆盖全部选择题").toBe(want.size);
      for (const row of x.body.rows) {
        const wq = want.get(Number(row.questionId));
        expect(wq, `交叉表题目 ${row.questionId} 不在 oracle`).toBeTruthy();
        for (const [channel, c] of wq!) {
          expect(row.counts[channel] ?? 0, `题目 ${row.questionId} 渠道 ${channel}`).toBe(c);
        }
      }
    }
  });
});
