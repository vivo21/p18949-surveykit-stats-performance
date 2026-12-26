-- 002：answers 索引补全（解法分支实现；基线分支本文件只有注释）。
-- 索引契约见 TASK §3.6：判分器按 indkey 前缀校验，INCLUDE 列不入 indkey。

-- ix1：面板聚合主索引。前缀 (survey_id, question_id, option_id)；
-- INCLUDE 覆盖聚合列，使 GROUPING SETS 聚合走 Index Only Scan，不再回表顺扫。
CREATE INDEX IF NOT EXISTS ix1_answers_panel
  ON answers (survey_id, question_id, option_id)
  INCLUDE (respondent, numeric_value, submitted_at);

-- ix2：明细键集分页 / 导出流式游标主索引。(submitted_at, id) 与 ORDER BY 同序，
-- 前缀等值 survey_id 后按索引序读取，计划无 Sort。
CREATE INDEX IF NOT EXISTS ix2_answers_cursor
  ON answers (survey_id, submitted_at, id);

-- ix3：按题去重人数（COUNT(DISTINCT respondent)）与 options 单题统计。
CREATE INDEX IF NOT EXISTS ix3_answers_question
  ON answers (question_id, respondent);

-- ix4：渠道筛选 / 交叉表。
CREATE INDEX IF NOT EXISTS ix4_answers_channel
  ON answers (survey_id, question_id, channel);
