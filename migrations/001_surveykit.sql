-- surveykit 基线表结构（六分支逐字节一致，做题时不得改列名/类型）。
-- 刻意不建任何二级索引：索引与执行计划组用例（i1–i6）考察实现者补索引的能力。
CREATE TABLE IF NOT EXISTS tenants (
  id int PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS surveys (
  id int PRIMARY KEY,
  tenant_id int NOT NULL REFERENCES tenants(id),
  title text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS questions (
  id int PRIMARY KEY,
  survey_id int NOT NULL REFERENCES surveys(id),
  kind text NOT NULL CHECK (kind IN ('single', 'multi', 'text', 'numeric')),
  prompt text NOT NULL,
  position int NOT NULL
);

CREATE TABLE IF NOT EXISTS options (
  id int PRIMARY KEY,
  question_id int NOT NULL REFERENCES questions(id),
  label text NOT NULL,
  position int NOT NULL
);

-- 作答行：一次提交（respondent）对一道题的一次作答。
-- single/numeric/text：每题一行；multi：每个选中项一行（option_id 不同）。
-- text/numeric 行 option_id 为 NULL；numeric_value 仅 numeric 题非空。
CREATE TABLE IF NOT EXISTS answers (
  id int PRIMARY KEY,
  tenant_id int NOT NULL,
  survey_id int NOT NULL,
  question_id int NOT NULL,
  option_id int,
  respondent int NOT NULL,
  channel text NOT NULL,
  text_value text,
  numeric_value numeric(10, 2),
  submitted_at timestamptz NOT NULL
);
