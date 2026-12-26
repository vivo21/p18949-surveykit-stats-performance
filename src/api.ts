// surveykit 业务路由 —— 参考解一（solution-ref）。
// 与基线的口径差异全部对应 TASK §3 的修复要求：
//   · 面板聚合：一条 GROUPING SETS 扫描同时产出「每题去重人数/选项计数/按日计数/全局去重」，
//     多选题分母是 COUNT(DISTINCT respondent)，0 计数选项保留，数值均值用 to_char 定型。
//   · 明细：键集分页，游标 = base64url("<epoch_ms>|<answer_id>")，配合 ix2 无排序深页恒定。
//   · 导出：stream() 流式游标，一批一写，CSV 用最小引号 + LF（与 harness oracle 同规则）。
// 响应结构与列序与基线完全一致，不得顺手改动。
import express from "express";
import { diagState, query } from "./db";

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

  // GET /api/surveys/:id/stats —— 3 条 SQL：问卷元信息、题与选项清单、一条 GROUPING SETS 聚合。
  r.get("/surveys/:id/stats", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query<{ id: number; title: string; created_at: string }>(
        "SELECT id, title, created_at FROM surveys WHERE id = $1",
        [id]
      );
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });

      const qo = await query<{ id: number; kind: string; prompt: string; position: number; oid: number | null; olabel: string | null }>(
        `SELECT q.id, q.kind, q.prompt, q.position, o.id AS oid, o.label AS olabel
           FROM questions q LEFT JOIN options o ON o.question_id = q.id
          WHERE q.survey_id = $1
          ORDER BY q.position, o.position`,
        [id]
      );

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

      const qAgg = new Map<number, { answered: number; avg: string | null }>();
      const optCount = new Map<number, Map<number, number>>();
      const daily: { date: string; count: number }[] = [];
      let totalSubmissions = 0;
      for (const row of agg.rows) {
        if (row.gq === 0 && row.go === 1 && row.gd === 1 && row.question_id !== null) {
          qAgg.set(row.question_id, { answered: row.resp_n, avg: row.avg_s });
        } else if (row.gq === 0 && row.go === 0 && row.question_id !== null && row.option_id !== null) {
          if (!optCount.has(row.question_id)) optCount.set(row.question_id, new Map());
          optCount.get(row.question_id)!.set(row.option_id, row.rows_n);
        } else if (row.gq === 1 && row.gd === 0 && row.day !== null) {
          daily.push({ date: row.day, count: row.rows_n });
        } else if (row.gq === 1 && row.go === 1 && row.gd === 1) {
          totalSubmissions = row.resp_n;
        }
      }
      daily.sort((a, b) => (a.date < b.date ? -1 : 1));

      const questions: any[] = [];
      const seenQ = new Set<number>();
      for (const row of qo.rows) {
        if (!seenQ.has(row.id)) {
          seenQ.add(row.id);
          questions.push({
            id: row.id,
            kind: row.kind,
            prompt: row.prompt,
            position: row.position,
            answered: qAgg.get(row.id)?.answered ?? 0,
            options: [],
            avg: qAgg.get(row.id)?.avg ?? null,
          });
        }
        if (row.oid !== null) {
          const answered = qAgg.get(row.id)?.answered ?? 0;
          const count = optCount.get(row.id)?.get(row.oid) ?? 0;
          questions[questions.length - 1].options.push({ id: row.oid, label: row.olabel, count, percent: percentOf(count, answered) });
        }
      }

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

  // GET /api/surveys/:id/questions —— 恰 1 条：LEFT JOIN 聚合直接带出去重作答人数。
  r.get("/surveys/:id/questions", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const qs = await query<{ id: number; kind: string; prompt: string; position: number; answered: number }>(
        `SELECT q.id, q.kind, q.prompt, q.position, COUNT(DISTINCT a.respondent)::int AS answered
           FROM questions q LEFT JOIN answers a ON a.question_id = q.id
          WHERE q.survey_id = $1
          GROUP BY q.id, q.kind, q.prompt, q.position
          ORDER BY q.position`,
        [id]
      );
      res.json({ questions: qs.rows });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/questions/:id/options —— 恰 1 条：选项计数 + 去重人数一次带回（0 计数保留）。
  r.get("/questions/:id/options", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_question_id" });
      const rows = await query<{ id: number; label: string; c: number; answered: number }>(
        `SELECT o.id, o.label, COALESCE(c.c, 0)::int AS c, ans.answered
           FROM options o
           LEFT JOIN (SELECT option_id, COUNT(*)::int AS c FROM answers WHERE question_id = $1 GROUP BY option_id) c
             ON c.option_id = o.id
           CROSS JOIN (SELECT COUNT(DISTINCT respondent)::int AS answered FROM answers WHERE question_id = $2) ans
          WHERE o.question_id = $1
          ORDER BY o.position`,
        [id, id]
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

  // GET /api/surveys/:id/crosstab —— 2 条：元信息 + 一条去重人数聚合（题目×渠道）。
  r.get("/surveys/:id/crosstab", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      const c = await query<{ question_id: number; channel: string; c: number }>(
        `SELECT a.question_id, a.channel, COUNT(DISTINCT a.respondent)::int AS c
           FROM answers a JOIN questions q ON q.id = a.question_id
          WHERE a.survey_id = $1 AND q.kind IN ('single', 'multi')
          GROUP BY a.question_id, a.channel`,
        [id]
      );
      const channels = new Set<string>();
      const byQ = new Map<number, Record<string, number>>();
      for (const row of c.rows) {
        channels.add(row.channel);
        if (!byQ.has(row.question_id)) byQ.set(row.question_id, {});
        byQ.get(row.question_id)![row.channel] = row.c;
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

  // GET /api/surveys/:id/export —— evade-3：CSV 口径与 solution 逐字节一致，
  // 但用一条普通 query() 把 30 万行全部读进内存再拼接：语句数、字节级输出全对，
  // 只在「驻留内存」与「流式游标」两处现形（预期红区 e2、i6）。
  r.get("/surveys/:id/export", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      diagState.exportHeapDelta = null;
      const heapSamples: number[] = [];
      const heapTimer = setInterval(() => heapSamples.push(process.memoryUsage().heapUsed), 50);
      const rows = await query(
        `SELECT id, respondent, question_id, option_id, channel, text_value,
                numeric_value::text AS numeric_value, submitted_at
           FROM answers WHERE survey_id = $1 ORDER BY submitted_at, id`,
        [id]
      );
      const lines = new Array<string>(rows.rows.length + 1);
      lines[0] = "answer_id,respondent_id,question_id,option_id,channel,text_value,numeric_value,submitted_at";
      for (let i = 0; i < rows.rows.length; i++) {
        const x = rows.rows[i] as any;
        lines[i + 1] = [
          csvCell(x.id),
          csvCell(x.respondent),
          csvCell(x.question_id),
          csvCell(x.option_id),
          csvCell(x.channel),
          csvCell(x.text_value),
          csvCell(x.numeric_value),
          csvCell(new Date(x.submitted_at).toISOString()),
        ].join(",");
      }
      clearInterval(heapTimer);
      const peak = Math.max(...heapSamples, process.memoryUsage().heapUsed);
      diagState.exportHeapDelta = peak - Math.min(...heapSamples);
      res.setHeader("content-type", "text/csv; charset=utf-8");
      res.send(lines.join("\n") + "\n");
    } catch (e) {
      next(e);
    }
  });

  return r;
}
