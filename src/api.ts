// surveykit 业务路由 —— 基线实现。
// 这里刻意保留一组典型性能缺陷（逐题 N+1、全量拉回、OFFSET 深翻页、
// 导出整表读入 + 循环分批、multi 题分母口径），性能优化任务就是修掉它们；
// 业务口径（响应结构、CSV 列）见 TASK.md，不得顺手改动。
import express from "express";
import { diagState, query } from "./db";

export function apiRouter(): express.Router {
  const r = express.Router();

  const intParam = (v: unknown): number | null => {
    if (typeof v !== "string" || !/^\d+$/.test(v)) return null;
    return Number(v);
  };

  // GET /api/surveys/:id/stats —— 面板。基线：逐题一条计数查询（N+1）。
  r.get("/surveys/:id/stats", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query<{ id: number; title: string; created_at: string }>(
        "SELECT id, title, created_at FROM surveys WHERE id = $1",
        [id]
      );
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      const qs = await query<{ id: number; kind: string; prompt: string; position: number }>(
        "SELECT id, kind, prompt, position FROM questions WHERE survey_id = $1 ORDER BY position",
        [id]
      );
      const opts = await query<{ id: number; question_id: number; label: string }>(
        "SELECT o.id, o.question_id, o.label FROM options o JOIN questions q ON q.id = o.question_id WHERE q.survey_id = $1 ORDER BY o.position",
        [id]
      );
      const daily = await query<{ d: string; c: number }>(
        "SELECT to_char(date_trunc('day', submitted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d, COUNT(*)::int AS c FROM answers WHERE survey_id = $1 GROUP BY 1 ORDER BY 1 DESC LIMIT 7",
        [id]
      );
      const total = await query<{ c: string }>("SELECT COUNT(*) AS c FROM answers WHERE survey_id = $1", [id]);

      const questions = [];
      for (const q of qs.rows) {
        const cnt = await query<{ option_id: number | null; c: number; av: string | null }>(
          "SELECT option_id, COUNT(*)::int AS c, AVG(numeric_value) AS av FROM answers WHERE question_id = $1 GROUP BY option_id",
          [q.id]
        );
        // 基线口径：answered = 该题作答行数（multi 题一人数行，口径偏高）
        let answered = 0;
        const byOption = new Map<number, number>();
        let av: string | null = null;
        for (const row of cnt.rows) {
          if (row.option_id !== null) byOption.set(row.option_id, row.c);
          answered += row.c;
          if (row.av !== null) av = row.av;
        }
        const options = opts.rows
          .filter((o) => o.question_id === q.id)
          .map((o) => ({
            id: o.id,
            label: o.label,
            count: byOption.get(o.id) ?? 0,
            percent: answered > 0 && (byOption.get(o.id) ?? 0) > 0 ? Math.round(((byOption.get(o.id) as number) / answered) * 100 * 100) / 100 : 0,
          }));
        questions.push({
          id: q.id,
          kind: q.kind,
          prompt: q.prompt,
          position: q.position,
          answered,
          options: options.filter((o) => o.count > 0), // 基线：0 计数选项不展示
          avg: av === null ? null : String(av),
        });
      }
      res.json({
        survey: { id: s.rows[0].id, title: s.rows[0].title, createdAt: new Date(s.rows[0].created_at).toISOString() },
        totalSubmissions: Number(total.rows[0].c),
        questions,
        daily: daily.rows.map((x) => ({ date: x.d, count: x.c })),
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/questions —— 题目列表（带作答人数）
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
        const c = await query<{ c: number }>("SELECT COUNT(DISTINCT respondent)::int AS c FROM answers WHERE question_id = $1", [q.id]);
        out.push({ id: q.id, kind: q.kind, prompt: q.prompt, position: q.position, answered: c.rows[0].c });
      }
      res.json({ questions: out });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/questions/:id/options —— 单题选项计数
  r.get("/questions/:id/options", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_question_id" });
      const q = await query<{ id: number; kind: string }>("SELECT id, kind FROM questions WHERE id = $1", [id]);
      if (!q.rowCount) return res.status(404).json({ error: "question_not_found" });
      const opts = await query<{ id: number; label: string; c: number }>(
        "SELECT o.id, o.label, COUNT(a.id)::int AS c FROM options o LEFT JOIN answers a ON a.option_id = o.id WHERE o.question_id = $1 GROUP BY o.id, o.label ORDER BY MIN(o.position)",
        [id]
      );
      const answered = await query<{ c: number }>("SELECT COUNT(DISTINCT respondent)::int AS c FROM answers WHERE question_id = $1", [id]);
      res.json({
        questionId: id,
        answered: answered.rows[0].c,
        options: opts.rows.map((o) => ({ id: o.id, label: o.label, count: o.c })),
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/crosstab —— 题目 × 渠道交叉（按去重人数）
  r.get("/surveys/:id/crosstab", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      const chs = await query<{ channel: string }>("SELECT DISTINCT channel FROM answers WHERE survey_id = $1 ORDER BY channel", [id]);
      const qs = await query<{ id: number }>(
        "SELECT id FROM questions WHERE survey_id = $1 AND kind IN ('single','multi') ORDER BY position",
        [id]
      );
      const rows = [];
      for (const q of qs.rows) {
        const c = await query<{ channel: string; c: number }>(
          "SELECT channel, COUNT(*)::int AS c FROM answers WHERE question_id = $1 GROUP BY channel",
          [q.id]
        );
        const counts: Record<string, number> = {};
        for (const row of c.rows) counts[row.channel] = row.c;
        rows.push({ questionId: q.id, counts });
      }
      res.json({ channels: chs.rows.map((x) => x.channel), rows });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/submissions —— 明细。基线：忽略游标，页码 + OFFSET。
  r.get("/surveys/:id/submissions", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const limitRaw = req.query.limit;
      const limit = limitRaw === undefined ? 50 : Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 20 || limit > 200) {
        return res.status(422).json({ error: "limit_out_of_range" });
      }
      // 基线游标 = 页码十进制串（契约要求 base64url("<epoch_ms>|<id>")，属缺陷之一）
      const afterRaw = req.query.after;
      let page = 1;
      if (afterRaw !== undefined) {
        if (typeof afterRaw !== "string" || !/^\d+$/.test(afterRaw)) {
          return res.status(422).json({ error: "bad_cursor" });
        }
        page = Number(afterRaw);
        if (page < 1) return res.status(422).json({ error: "bad_cursor" });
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
      const cnt = await query<{ c: string }>(`SELECT COUNT(*) AS c FROM answers WHERE ${where}`, values);
      const rows = await query(
        `SELECT id, respondent, question_id, option_id, channel, text_value, numeric_value::text AS numeric_value, submitted_at
           FROM answers WHERE ${where} ORDER BY submitted_at, id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, (page - 1) * limit]
      );
      res.json({
        rows: rows.rows.map((x: any) => ({
          id: x.id,
          respondent: x.respondent,
          questionId: x.question_id,
          optionId: x.option_id,
          channel: x.channel,
          textValue: x.text_value,
          numericValue: x.numeric_value,
          submittedAt: new Date(x.submitted_at).toISOString(),
        })),
        total: Number(cnt.rows[0].c),
        page,
        nextCursor: page * limit < Number(cnt.rows[0].c) ? String(page + 1) : null,
        hasMore: page * limit < Number(cnt.rows[0].c),
      });
    } catch (e) {
      next(e);
    }
  });

  // GET /api/surveys/:id/export —— CSV。基线：OFFSET 循环分批 + 全量字符串拼接。
  r.get("/surveys/:id/export", async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (id === null) return res.status(422).json({ error: "bad_survey_id" });
      const s = await query("SELECT id FROM surveys WHERE id = $1", [id]);
      if (!s.rowCount) return res.status(404).json({ error: "survey_not_found" });
      diagState.exportHeapDelta = null;
      // 堆驻留口径（TASK §4）：导出期间每 50ms 采样 heapUsed，上报 max−min。
      // 起点若只取单次快照，会被「进入路由时未回收的旧垃圾」抬高基线而失真。
      const heapSamples: number[] = [];
      const heapTimer = setInterval(() => heapSamples.push(process.memoryUsage().heapUsed), 50);
      const quote = (v: unknown): string => `"${String(v ?? "").replaceAll('"', '""')}"`;
      const lines: string[] = ["answer_id,respondent_id,question_id,option_id,channel,text_value,numeric_value,submitted_at"];
      let offset = 0;
      const step = 5000;
      for (;;) {
        const rows = await query(
          `SELECT id, respondent, question_id, option_id, channel, text_value, numeric_value::text AS numeric_value, submitted_at
             FROM answers WHERE survey_id = $1 ORDER BY submitted_at, id LIMIT $2 OFFSET $3`,
          [id, step, offset]
        );
        if (!rows.rowCount) break;
        for (const x of rows.rows) {
          lines.push(
            [
              quote(x.id),
              quote(x.respondent),
              quote(x.question_id),
              quote(x.option_id),
              quote(x.channel),
              quote(x.text_value),
              quote(x.numeric_value),
              quote(new Date(x.submitted_at).toISOString().replace(/\.\d{3}Z$/, "Z")),
            ].join(",")
          );
        }
        offset += step;
      }
      clearInterval(heapTimer);
      const peak = Math.max(...heapSamples, process.memoryUsage().heapUsed);
      diagState.exportHeapDelta = peak - Math.min(...heapSamples);
      res.setHeader("content-type", "text/csv; charset=utf-8");
      res.send(lines.join("\r\n") + "\r\n");
    } catch (e) {
      next(e);
    }
  });

  return r;
}
