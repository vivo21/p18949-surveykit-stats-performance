// surveykit 业务路由 —— 参考解二（alt-ref）。
// 与参考解一同口径、不同实现路径：
//   · 面板聚合：与解一相同的一条 GROUPING SETS（i 组契约 + 本机数据分布下这是唯一
//     能让 planner 放弃 Seq Scan 的形态，见 stats 路由注释）；装配方向相反：
//     解一由聚合行反推清单，解二「清单 × 查表」。
//   · 题目列表：相关子计划（SubPlan），不是 JOIN+GROUP BY。
//   · 单题选项：LATERAL 相关子查询；交叉表：json_build_object 聚合。
//   · 明细/导出：同用键集游标与 stream()，批大小不同（1000）。
// 响应结构与列序与基线完全一致，不得顺手改动。
import express from "express";
import { diagState, query, stream } from "./db";

const percentOf = (count: number, answered: number): number =>
  answered > 0 ? Math.round((count / answered) * 100 * 100) / 100 : 0;

// CSV 单元格引号规则与判分 oracle（harness.csvCell）逐字一致：最小引号。
const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export function apiRouter(): express.Router {
  const r = express.Router();

  const intParam = (v: unknown): number | null => {
    if (typeof v !== "string" || !/^\d+$/.test(v)) return null;
    return Number(v);
  };

  const decodeCursor = (raw: string): { ms: number; id: number } | null => {
    const s = Buffer.from(raw, "base64url").toString("utf-8");
    const m = /^(\d+)\|(\d+)$/.exec(s);
    if (!m) return null;
    return { ms: Number(m[1]), id: Number(m[2]) };
  };
  const encodeCursor = (ms: number, id: number): string => Buffer.from(`${ms}|${id}`).toString("base64url");

  // GET /api/surveys/:id/stats —— 4 条 SQL：元信息、多层聚合（GROUPING SETS）、
  // 题目清单、选项清单（零计数由清单×查表保证）。
  r.get("/surveys/:id/stats", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query<{ id: number; title: string; created_at: string }>(
        "SELECT id, title, created_at FROM surveys WHERE id = $1",
        [id]
      );
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });

      // 面板聚合必须是一条多层聚合：本机实测（TASK §3.6 附注）survey 1 占表 75%，
      // 任何「按层级拆多条 GROUP BY」的写法 planner 都选 Seq Scan+HashAgg（堆 33MB
      // 小于 ix1 25MB+回表代价，random_page_cost=4），i1/i2/i5 必红；只有多层聚合
      // 单扫令 GroupAggregate 沿 ix1 索引序胜出。两条参考解在此收敛，差异在装配层。
      const agg = await query<{
        question_id: number | null; option_id: number | null; day: string | null;
        gq: number; go: number; gd: number; rows_n: number; resp_n: number; avg_s: string | null;
      }>(
        `SELECT question_id, option_id,
                to_char(date_trunc('day', submitted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                GROUPING(question_id)::int AS gq,
                GROUPING(option_id)::int AS go,
                GROUPING(date_trunc('day', submitted_at) AT TIME ZONE 'UTC')::int AS gd,
                COUNT(*)::int AS rows_n,
                COUNT(DISTINCT respondent)::int AS resp_n,
                to_char(ROUND(AVG(numeric_value), 2), 'FM999999990.00') AS avg_s
           FROM answers
          WHERE survey_id = $1
          GROUP BY GROUPING SETS (
            (question_id),
            (question_id, option_id),
            (date_trunc('day', submitted_at) AT TIME ZONE 'UTC'),
            ()
          )`,
        [id]
      );

      // 装配走「清单 × 查表」：questions/options 两次清单查询定顺序与零值，
      // 聚合行只作字典（与参考解一「由聚合行反推清单」方向相反）。
      const lists = await Promise.all([
        query<{ id: number; kind: string; prompt: string; position: number }>(
          "SELECT id, kind, prompt, position FROM questions WHERE survey_id = $1 ORDER BY position",
          [id]
        ),
        query<{ question_id: number; id: number; label: string }>(
          "SELECT o.question_id, o.id, o.label FROM options o JOIN questions q ON q.id = o.question_id WHERE q.survey_id = $1 ORDER BY o.id",
          [id]
        ),
      ]);
      const qMeta = lists[0];
      const optList = lists[1];

      const qLevel = new Map<number, { answered: number; avg: string | null }>();
      const oLevel = new Map<number, number>(); // key: question_id * 2^20 + option_id（避免嵌套 Map）
      const daily: { date: string; count: number }[] = [];
      let totalSubmissions = 0;
      for (const row of agg.rows) {
        switch (`${row.gq}${row.go}${row.gd}`) {
          case "011":
            qLevel.set(row.question_id!, { answered: row.resp_n, avg: row.avg_s });
            break;
          case "001":
            oLevel.set(row.question_id! * 0x100000 + row.option_id!, row.rows_n);
            break;
          case "110":
            daily.push({ date: row.day!, count: row.rows_n });
            break;
          default:
            totalSubmissions = row.resp_n;
        }
      }
      daily.sort((a, b) => a.date.localeCompare(b.date));

      const optionsByQ = new Map<number, { id: number; label: string; count: number }[]>();
      for (const o of optList.rows) {
        if (!optionsByQ.has(o.question_id)) optionsByQ.set(o.question_id, []);
        optionsByQ.get(o.question_id)!.push({ id: o.id, label: o.label, count: oLevel.get(o.question_id * 0x100000 + o.id) ?? 0 });
      }
      const questions = qMeta.rows.map((q) => {
        const answered = qLevel.get(q.id)?.answered ?? 0;
        return {
          ...q,
          answered,
          avg: qLevel.get(q.id)?.avg ?? null,
          options: (optionsByQ.get(q.id) ?? []).map((o) => ({ ...o, percent: percentOf(o.count, answered) })),
        };
      });

      res.json({
        survey: { id: s.rows[0].id, title: s.rows[0].title, createdAt: new Date(s.rows[0].created_at).toISOString() },
        totalSubmissions,
        questions,
        daily,
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/questions —— 恰 1 条：每题作答人数走相关子计划
  // （SubPlan），不展开成 JOIN+GROUP BY；仍是一条客户端语句。
  r.get("/surveys/:id/questions", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const qs = await query<{ id: number; kind: string; prompt: string; position: number; answered: number }>(
        `SELECT q.id, q.kind, q.prompt, q.position,
                (SELECT COUNT(DISTINCT a.respondent)::int
                   FROM answers a
                  WHERE a.survey_id = q.survey_id AND a.question_id = q.id) AS answered
           FROM questions q
          WHERE q.survey_id = $1
          ORDER BY q.position`,
        [id]
      );
      res.json({ questions: qs.rows });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/questions/:id/options —— 恰 1 条：选项清单驱动，计数与去重人数走
  // LATERAL 相关子查询（与参考解一「聚合子查询挂 JOIN」不同：每个选项就地取数）。
  r.get("/questions/:id/options", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_question_id" });
      const rows = await query<{ id: number; label: string; c: number; answered: number }>(
        `SELECT o.id, o.label, oc.c, ans.answered
           FROM options o
           CROSS JOIN LATERAL (
             SELECT COUNT(*)::int AS c FROM answers a
              WHERE a.question_id = o.question_id AND a.option_id = o.id
           ) oc
           CROSS JOIN LATERAL (
             SELECT COUNT(DISTINCT respondent)::int AS answered FROM answers a
              WHERE a.question_id = o.question_id
           ) ans
          WHERE o.question_id = $1
          ORDER BY o.position`,
        [id]
      );
      res.json({
        questionId: id,
        answered: rows.rows[0]?.answered ?? 0,
        options: rows.rows.map((o) => ({ id: o.id, label: o.label, count: o.c })),
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/crosstab —— 2 条：元信息 + 一条聚合，单元格由
  // json_build_object 直接成对象回传（省一次列名映射，装配在 TS 侧完成）。
  r.get("/surveys/:id/crosstab", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      const c = await query<{ cell: { qid: number; ch: string; n: number } }>(
        `SELECT json_build_object('qid', a.question_id, 'ch', a.channel, 'n', COUNT(DISTINCT a.respondent)::int) AS cell
           FROM answers a JOIN questions q ON q.id = a.question_id
          WHERE a.survey_id = $1 AND q.kind IN ('single', 'multi')
          GROUP BY a.question_id, a.channel`,
        [id]
      );
      const channels = new Set<string>();
      const byQ = new Map<number, Record<string, number>>();
      for (const { cell } of c.rows) {
        channels.add(cell.ch);
        if (!byQ.has(cell.qid)) byQ.set(cell.qid, {});
        byQ.get(cell.qid)![cell.ch] = cell.n;
      }
      res.json({
        channels: [...channels].sort(),
        rows: [...byQ.entries()].map(([questionId, counts]) => ({ questionId, counts })),
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/submissions —— 键集分页：2 条（元信息 + 页查）。
  // 游标契约（TASK §3.5）：base64url("<epoch_ms>|<answer_id>")；取 limit+1 行判 hasMore。
  r.get("/surveys/:id/submissions", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const limitRaw = req.query.limit;
      const limit = limitRaw === undefined ? 50 : Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 20 || limit > 200) {
        return res.status(422).json({ error: "limit_out_of_range" });
      }
      let cursor: { ms: number; id: number } | null = null;
      const afterRaw = req.query.after;
      if (afterRaw !== undefined) {
        if (typeof afterRaw !== "string") return res.status(422).json({ error: "bad_cursor" });
        cursor = decodeCursor(afterRaw);
        if (!cursor) return res.status(422).json({ error: "bad_cursor" });
      }
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });

      let where = "survey_id = $1";
      const values: unknown[] = [id];
      const channel = req.query.channel;
      if (channel !== undefined) {
        if (typeof channel !== "string" || channel === "") return res.status(422).json({ error: "bad_channel" });
        values.push(channel);
        where += ` AND channel = $${values.length}`;
      }
      const respondent = req.query.respondent;
      if (respondent !== undefined) {
        if (typeof respondent !== "string" || !/^\d+$/.test(respondent)) return res.status(422).json({ error: "bad_respondent" });
        values.push(Number(respondent));
        where += ` AND respondent = $${values.length}`;
      }
      if (cursor) {
        values.push(new Date(cursor.ms), cursor.id);
        where += ` AND (submitted_at, id) > ($${values.length - 1}, $${values.length})`;
      }
      values.push(limit + 1);
      const rows = await query(
        `SELECT id, respondent, question_id, option_id, channel, text_value, numeric_value::text AS numeric_value, submitted_at
           FROM answers WHERE ${where} ORDER BY submitted_at, id LIMIT $${values.length}`,
        values
      );
      const out = rows.rows.slice(0, limit) as any[];
      const hasMore = rows.rows.length > limit;
      const last = out[out.length - 1];
      res.json({
        rows: out.map((x) => ({
          id: x.id,
          respondent: x.respondent,
          questionId: x.question_id,
          optionId: x.option_id,
          channel: x.channel,
          textValue: x.text_value,
          numericValue: x.numeric_value,
          submittedAt: new Date(x.submitted_at).toISOString(),
        })),
        nextCursor: hasMore && last ? encodeCursor(new Date(last.submitted_at).getTime(), last.id) : null,
        hasMore,
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/export —— 流式导出：1 条 stream() 主查（按 ix2 索引序、无 Sort），
  // 每批格式化即 res.write，导出全程不整表驻留（TASK §4 的堆采样口径同 db.ts 注释）。
  r.get("/surveys/:id/export", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      diagState.exportHeapDelta = null;
      const heapSamples: number[] = [];
      const heapTimer = setInterval(() => heapSamples.push(process.memoryUsage().heapUsed), 50);
      res.setHeader("content-type", "text/csv; charset=utf-8");
      // 表头与首批数据合并为同一次 res.write：分两次写时 TCP 分块可能把「首块」切在
      // 表头与首批之间，判分要求的「首块含表头之外的数据行」就会假红。
      let firstBatch = true;
      try {
        await stream(
          `SELECT id, respondent, question_id, option_id, channel, text_value,
                  numeric_value::text AS numeric_value, submitted_at
             FROM answers WHERE survey_id = $1 ORDER BY submitted_at, id`,
          [id],
          1000,
          (batch) => {
            const header = "answer_id,respondent_id,question_id,option_id,channel,text_value,numeric_value,submitted_at\n";
            const lines = new Array<string>(batch.length);
            for (let i = 0; i < batch.length; i++) {
              const x = batch[i];
              lines[i] = [
                csvCell(x[0]),
                csvCell(x[1]),
                csvCell(x[2]),
                csvCell(x[3]),
                csvCell(x[4]),
                csvCell(x[5]),
                csvCell(x[6]),
                csvCell(new Date(x[7]).toISOString()),
              ].join(",");
            }
            res.write((firstBatch ? header : "") + lines.join("\n") + "\n");
            firstBatch = false;
          }
        );
      } finally {
        clearInterval(heapTimer);
      }
      const peak = Math.max(...heapSamples, process.memoryUsage().heapUsed);
      diagState.exportHeapDelta = peak - Math.min(...heapSamples);
      res.end();
    } catch (e) {
      next(e);
    }
  });

  return r;
}
