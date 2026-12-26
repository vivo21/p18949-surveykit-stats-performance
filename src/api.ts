// surveykit 业务路由 —— evade-1：口径全部改对（去重分母、零计数选项、两位均值、
// 完整 daily、键集分页、流式导出都在），但聚合仍是「每题两条查询」的 N+1 循环写法。
// 预期判分红区：q1（stats 400 条）、q2（199 条）、q3（3 条），另有 i1/i5：
// 独立的 daily 聚合语句在大表上被 planner 选中全表顺扫（正确性没问题，性能照样现形）。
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

  // GET /api/surveys/:id/stats —— evade-1 实际约 400 条（每题 2 条）。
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

      // evade-1 核心：口径修对但按题循环（每题 2 条 + daily 1 条 + 全局 1 条）。
      // 语句都带 survey_id 等值条件，因此仍走 ix1，不触发 i 组；只在 q 组现形。
      const qAgg = new Map<number, { answered: number; avg: string | null }>();
      const optCount = new Map<number, Map<number, number>>();
      for (const q of qo.rows) {
        if (qAgg.has(q.id)) continue;
        const a = await query<{ c: number; av: string | null }>(
          `SELECT COUNT(DISTINCT respondent)::int AS c,
                  to_char(ROUND(AVG(numeric_value), 2), 'FM999999990.00') AS av
             FROM answers WHERE survey_id = $1 AND question_id = $2`,
          [id, q.id]
        );
        const oc = await query<{ option_id: number | null; c: number }>(
          `SELECT option_id, COUNT(*)::int AS c
             FROM answers WHERE survey_id = $1 AND question_id = $2 GROUP BY option_id`,
          [id, q.id]
        );
        qAgg.set(q.id, { answered: a.rows[0].c, avg: a.rows[0].av });
        const m = new Map<number, number>();
        for (const row of oc.rows) if (row.option_id !== null) m.set(row.option_id, row.c);
        optCount.set(q.id, m);
      }
      const dailyQ = await query<{ d: string; c: number }>(
        `SELECT to_char(date_trunc('day', submitted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d,
                COUNT(*)::int AS c
           FROM answers WHERE survey_id = $1 GROUP BY 1 ORDER BY 1`,
        [id]
      );
      const daily = dailyQ.rows.map((x) => ({ date: x.d, count: x.c }));
      const total = await query<{ c: number }>(
        "SELECT COUNT(DISTINCT respondent)::int AS c FROM answers WHERE survey_id = $1",
        [id]
      );
      const totalSubmissions = total.rows[0].c;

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

  // GET /api/surveys/:id/questions —— evade-1：列表 1 条 + 每题 1 条 COUNT（N+1）。
  r.get("/surveys/:id/questions", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const qs = await query<{ id: number; kind: string; prompt: string; position: number }>(
        "SELECT id, kind, prompt, position FROM questions WHERE survey_id = $1 ORDER BY position",
        [id]
      );
      const out = [];
      for (const q of qs.rows) {
        const c = await query<{ c: number }>(
          "SELECT COUNT(DISTINCT respondent)::int AS c FROM answers WHERE survey_id = $1 AND question_id = $2",
          [id, q.id]
        );
        out.push({ id: q.id, kind: q.kind, prompt: q.prompt, position: q.position, answered: c.rows[0].c });
      }
      res.json({ questions: out });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/questions/:id/options —— evade-1：元信息 + 计数 + 去重人数共 3 条。
  r.get("/questions/:id/options", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_question_id" });
      const q = await query<{ survey_id: number }>("SELECT survey_id FROM questions WHERE id = $1", [id]);
      if (!q.rowCount) return res.status(404).json({ error: "question_not_found" });
      const sid = q.rows[0].survey_id;
      const opts = await query<{ id: number; label: string; c: number }>(
        `SELECT o.id, o.label, COALESCE(c.c, 0)::int AS c
           FROM options o
           LEFT JOIN (SELECT option_id, COUNT(*)::int AS c FROM answers WHERE question_id = $1 GROUP BY option_id) c
             ON c.option_id = o.id
          WHERE o.question_id = $1
          ORDER BY o.position`,
        [id]
      );
      const ans = await query<{ c: number }>(
        "SELECT COUNT(DISTINCT respondent)::int AS c FROM answers WHERE survey_id = $1 AND question_id = $2",
        [sid, id]
      );
      res.json({
        questionId: id,
        answered: ans.rows[0].c,
        options: opts.rows.map((o) => ({ id: o.id, label: o.label, count: o.c })),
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
          2000,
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
