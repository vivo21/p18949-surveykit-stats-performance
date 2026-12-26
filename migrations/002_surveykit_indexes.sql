-- 002（evade-2）：索引「建了但形状不对」——没有任何一条满足 TASK §3.6 的复合前缀契约。
-- 面板/明细/导出的写法与 solution-ref 相同（键集、流式都在），只弱在索引设计。
-- 预期判分红区：i2（聚合语句找不到 (survey_id,question_id,option_id) 前缀索引）、
--               i3（明细语句找不到 (survey_id,submitted_at) 前缀索引）；其余组绿。

-- 只有单列/错位复合：聚合过滤走 survey_id 位图，明细排序走全局 (submitted_at,id)。
CREATE INDEX IF NOT EXISTS ix1_weak_question
  ON answers (question_id, option_id);

CREATE INDEX IF NOT EXISTS ix2_weak_time
  ON answers (submitted_at, id);

CREATE INDEX IF NOT EXISTS ix3_weak_resp
  ON answers (question_id, respondent);

CREATE INDEX IF NOT EXISTS ix4_weak_survey
  ON answers (survey_id);
