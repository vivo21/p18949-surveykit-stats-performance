# 问卷统计面板（surveykit）：React + Node 聚合性能优化题

一句话：一个 40 万行作答流水上的问卷统计面板慢得没法用——聚合把 200 次往返当循环用、
明细翻页越翻越慢、导出把整表吞进内存。把「慢」修成可执行的断言，不许改响应契约。

## 1. 题目背景

surveykit 是一个多租户问卷平台的统计侧：PostgreSQL（`answers` 表 400,000 行）+
Express 5 接口 + React 面板。面板一次要渲染 198 道题的选项分布、数值题均值、
按日提交趋势、题目×渠道交叉表，外加一张可筛选翻页的作答明细和一个 CSV 导出。

基线实现（`main` 分支）是典型的「功能对、性能死」：

- 统计面板按题循环发 SQL（每题 2 条起），一次面板请求 203 条 SQL；
- 多选题占比分母错用「选择次数」而非「去重提交人数」；
- 明细用 `OFFSET n` 翻页，页码越深扫得越多；游标不是稳定契约；
- 导出一次性 `query()` 全表进内存再拼字符串（实测堆增量峰值 ≈47 MB）；
- 前端每个按键发一次明细请求、不中止在途请求、50 行全量渲染。

你要在**不改动任何响应结构、列序、校验行为**的前提下，把这些变成判分器能验证的性能契约。

## 2. 现场症状（不给答案）

| 症状 | 现场观测 |
| --- | --- |
| 打开面板转 3 秒 | 面板接口一次发出 203 条 SQL（观测层统计） |
| 多选题占比加起来超过 100% | 分母用了行数，不是去重人数 |
| 有选项从没被选过，面板上看不见 | 零计数选项被 INNER 语义吞掉 |
| 均值显示 16 位小数 | 直接回传浮点，没有定点化 |
| 趋势图日期是倒的、且缺日期 | 只返回了出现过的 7 天且倒序 |
| 翻到第 60 页要 2 秒 | OFFSET 深翻页；EXPLAIN 显示实读 1200+ 行 |
| 导出时进程内存翻一倍 | 全表缓冲后一次 write |
| 输入筛选时每键一发请求 | 无防抖、无中止；DOM 里 50 行全渲染 |

## 3. 必须保留的既有契约

### 3.1 数据（`scripts/seed.mjs` 固定 SEED=20261226，不得改行数）

- `answers` 恰 400,000 行；问卷 1 恰 300,000 行；全库 300 份问卷、4,833 道题。
- 问卷 1 固定 198 题：100 单选 / 40 多选 / 28 文本 / 30 数值；提交人编号 1..1515。
- 多选题一人数行（每选中项一行）；`multi` 之外每题一人一行。
- 作答时间落在 2026-11-30 .. 2026-12-19（UTC）20 个自然日，每个都有作答。
- 渠道六值：短信 / 邮件 / App内嵌 / 企业微信 / 小程序 / 线下问卷机。
- seed 保证问卷 1 存在「有作答题目下的零计数选项」（首道单选与首道多选的末选项全卷禁选）。

### 3.2 参数与校验（现状行为，必须保持）

- `GET /api/surveys/:id`：`id` 非纯数字 → 422 `bad_survey_id`；不存在 → 404 `survey_not_found`。
- `GET /api/surveys/:id/submissions`：`limit` 缺省 50，允许 20..200，越界 422 `limit_out_of_range`；
  `respondent` 必须纯数字否则 422 `bad_respondent`；`channel` 空串 422 `bad_channel`；
  `after` 游标解不开 422 `bad_cursor`。
- 非法参数一律 422，不许悄悄兜底。

### 3.3 响应结构（六分支逐字节同构，判分按 oracle 对拍）

- `stats`：`{ survey:{id,title,createdAt}, totalSubmissions, questions:[{id,kind,prompt,position,answered,options:[{id,label,count,percent}],avg}], daily:[{date,count}] }`
- 聚合口径（判分 oracle 独立计算）：
  - `answered` / `percent` 分母 = **去重提交人数** `COUNT(DISTINCT respondent)`（多选题行>人，必考点）；
  - `percent = round(count/answered*100*100)/100`（两位小数的数值，不是字符串）；
  - 所有选项必须出现，未选中的 `count=0, percent=0`；
  - `avg` 为**字符串**，恰两位小数：`to_char(ROUND(AVG(numeric_value),2),'FM999999990.00')`；
  - `daily` 与 oracle 全量对拍：完整 20 天、按日期升序、计数精确；
  - `totalSubmissions` = 去重提交人数（不是行数）。
- `submissions`：`{ rows:[{id,respondent,questionId,optionId,channel,textValue,numericValue(string),submittedAt(ISO)}], nextCursor, hasMore }`；**无** `total` 字段（COUNT 会击穿深翻页预算）。
- `crosstab`：`{ channels:[升序], rows:[{questionId,counts}] }`，值为去重人数口径，仅 `single/multi` 题。
- `export`：`text/csv`，行序 `ORDER BY submitted_at, id`；单元格引号规则=最小引号（仅当含 `"`、`,`、换行才加引号，内部引号翻倍）；换行符 LF；行尾一个 LF。

### 3.4 SQL 条数上限（观测层计数，见 §4）

| 端点 | 上限 |
| --- | --- |
| stats 面板 | ≤ 4 |
| questions 列表（含每题 answered） | 恰 1 |
| 单题 options（含 answered） | 恰 1 |
| crosstab | ≤ 3 |
| submissions 首页 / 渠道筛选 / 深页 | ≤ 3（且条数不随页深增加） |
| export | ≤ 2 |

### 3.5 游标契约（键集分页，不是 OFFSET）

- `nextCursor = base64url("<epoch_ms>|<answer_id>")`；`answer_id` 是本页最后一行的 `id`。
- 页查询谓词用行构造器 `(submitted_at, id) > ($a, $b)`，`ORDER BY submitted_at, id`（升序）。
- 取 `limit+1` 行判 `hasMore`；`hasMore=false` 时 `nextCursor=null`。
- 不许返回 `total`；不许自造 `page/offset` 参数。

### 3.6 索引契约（判分器按 `pg_index` indkey 前缀校验 + 对真实语句 EXPLAIN）

在 `migrations/002_*.sql`（分支自有文件）补索引，至少：

- **面板聚合索引**：被聚合语句实际使用的索引，indkey 前三列必须是
  `(survey_id, question_id, option_id)`；聚合所需列（respondent, numeric_value, submitted_at）
  放 `INCLUDE`，使聚合走 Index Only Scan。
- **明细/导出索引**：明细与导出语句使用的索引前缀 `(survey_id, submitted_at, …)`，
  且这两条语句的计划树里**不得出现任何 Sort 节点**（排序由索引序提供）。

执行计划判分口径（i 组）对「实现真实发出的语句」（观测层捕获的 text+values）做
`EXPLAIN`：面板与 daily 相关语句不得出现 `answers` 的 Seq Scan；导出主查必须是
`stream()` 游标（观测层 kind=stream）。

实现者注意（本机实测）：问卷 1 占全表 75%，任何「按聚合层级拆成多条单层 GROUP BY」的
写法 planner 都选 Seq Scan+HashAgg（堆 33 MB 小于索引 25 MB+回表），只有把
题级/选项级/日级/全局**多层聚合并进一条 GROUPING SETS 语句**才稳定走 ix1 索引序。
这是判分口径的物理含义，不是提示标准答案：语句怎么写仍由你定。

### 3.7 前端组件契约（`web/src/StatsPage.tsx`，jsdom 判分）

- props：`fetchImpl?: typeof fetch`（判分注入 mock）；testid：`stats-root`、`total-submissions`、
  `q-{id}`、`opt-{id}`、`filter-input`、`sub-viewport`、`sub-{id}`、`sub-empty`、`load-more`。
- 挂载恰好发两个请求（面板 + 明细首页），各一次。
- 筛选输入 **300ms 防抖**：连打三键，防抖窗口内 0 请求，到期后恰 1 请求且带最终值。
- 筛选变化**立即**中止在途明细请求（fetch 必须挂 `AbortController.signal`）。
- 虚拟窗：已加载 50 行时 DOM 中明细行 ∈ [10, 18]；`SUB_ROW_HEIGHT=36`、`SUB_VIEW_HEIGHT=360` 导出常量不得改。
- 翻页请求原样透传上页 `nextCursor`（`after=` 参数），不得自造 `page` 参数。
- 明细为空显示 `sub-empty`。

## 4. 判分口径：访问模式，不赌毫秒

- **观测层**（`src/db.ts`，六分支逐字节一致）：每条客户端 SQL 记录 text/values/行数；
  `stream()` 记 kind=stream 一次；`GET /api/__diag/last-sql` 回读最近一次请求的记录。
  q 组条数与 i 组 EXPLAIN 全部基于这份捕获，**不解析实现源码**。
- **堆增量**（export）：路由内 50 ms 间隔采样 `process.memoryUsage().heapUsed`，
  `exportHeapDelta = max(采样) - min(采样)`，端点 `/api/__diag/mem` 回读；阈值 **< 32 MB**。
  基线（全表缓冲）实测 ≈47-50 MB，流式实现实测 <5 MB。不用端点前后单快照差
  （进路由时未回收垃圾会虚高，见 §10）。
- **正确性对拍**：a/p/e 组期望值全部由 verifier 内独立 oracle（手写 SQL + 手写 CSV 拼串）
  当场计算，与被测实现的写法无关；e1 是导出全文 sha256 对拍。
- 判分不依赖秒表数字：没有「响应必须 <50ms」这类断言；深翻页 p2 断言的是
  EXPLAIN ANALYZE 实读行数 ≤65 与语句条数，不是耗时。

## 5. verifier 的 32 例（六文件，串行，每轮空库重建）

| 组 | 例 | 判什么 |
| --- | --- | --- |
| q×7 | 各端点一次请求的 SQL 条数上限（q1 面板≤4 且 questions=198；q2 恰1；q3 恰1；q4 ≤3；q5 ≤3；q6 ≤2；q7 渠道筛选 ≤3） | 往返次数 |
| a×6 | a1 单选逐题计数/人数/占比对拍；a2 多选去重分母 + totalSubmissions；a3 零计数选项必须出现；a4 均值两位字符串；a5 daily 20 天全量升序对拍；a6 交叉表去重人数 | 聚合口径 |
| p×4 | p1 连续 60 页游标遍历 ≡ SQL OFFSET 逐页 + 游标编码契约；p2 第 60 页语句条数与首页一致且 EXPLAIN ANALYZE 实读 ≤65 行；p3 越末游标空页 hasMore=false；p4 非法参数全 422 | 键集分页 |
| e×3 | e1 导出 sha256 与 oracle 逐字节一致；e2 堆增量峰值 <32 MB；e3 首块（同一 write 含表头+数据行）10 s 内到达且导出 SQL ≤2 | 流式导出 |
| i×6 | i1 面板触及 answers 的语句无 Seq Scan；i2 聚合索引 indkey 前缀 (survey_id,question_id,option_id)；i3 明细索引前缀 (survey_id,submitted_at)；i4 明细计划无 Sort；i5 daily 无 Seq Scan；i6 导出必须 kind=stream 且计划无 Sort 用索引 | 索引/计划 |
| f×6 | f1 挂载两请求；f2 空态；f3 300ms 防抖；f4 立即中止在途；f5 虚拟窗 10-18 行；f6 游标透传 | 前端交互 |

判分器自身六分支逐字节一致（含 `verifier/harness.ts`、`global-setup.mts`、
`src/db.ts`、`src/main.ts`、`server.js`、`scripts/*`、`migrations/001_*`）。
每轮 `DROP DATABASE` 重建，防索引残留让没建索引的实现误过。

## 6. 分支与台账（完整实测见 EVIDENCE.md）

| 分支 | 内容 | 判分 |
| --- | --- | --- |
| `main` | 基线现场（症状全部真实） | 25 F / 7 G |
| `solution-ref` | 参考解一：GROUPING SETS 面板聚合、行构造器键集、pg-cursor 流式导出、命令式防抖+中止+虚拟窗 | 32/32 |
| `alt-ref` | 参考解二：聚合收敛同一条 GROUPING SETS（§3.6 物理约束），装配方向相反（清单×查表）、SubPlan 题目列表、LATERAL 选项计数、json_build_object 交叉表、effect 声明式防抖 | 32/32 |
| `evade-1` | 语义全对但面板按题循环（N+1） | 红 {q1,q2,q3,i1,i5} |
| `evade-2` | 索引建了但形状不对（无前缀契约列序） | 红 {i2,i3} |
| `evade-3` | 字节全对但导出全表缓冲 | 红 {e2,i6} |

另有四枚变异探针（对 solution-ref 逐枚施加，`evidence/raw/probe_*.txt`）：
占比分母换行数 → 恰 a2 红；`nextCursor` 恒 null → 恰 p1 红；ix1 列序换错 → 恰 i2 红；
CSV 无条件加引号 → 恰 e1 红。探针证明判分定位精确，不是「全红吓阻」。

## 7. 环境要求与启动步骤

前置：Node ≥ 20（本机 22.x）、PostgreSQL 17 监听 `127.0.0.1:5433`（用户 `postgres`，密码 `clawhunt123`；
可用 `PGPASSFILE` 或环境变量覆盖）、npm。

```bash
# 1) 依赖（根目录给后端与判分器，web/ 给前端）
npm ci
npm --prefix web ci

# 2) 建库/迁移/灌数（判分编排会自动做；手动调试时）
npm run migrate && npm run seed

# 3) 起后端（8152）
npm run server

# 4) 判分（无人值守：自动空库重建 → migrate → seed → 起服 → 清理）
bash verifier/run.sh
```

## 8. 验收标准映射（工单五条）

| 工单验收 | 本包对应 |
| --- | --- |
| 1 完整题：任务说明/workspace/参考解/verifier | 本文 + `main` 分支现场 + 两条参考解分支 + 32 例 verifier |
| 2 独立启动稳定复现 | 全新空目录 clone → `npm ci` → `run.sh` 台账一致（EVIDENCE §1）；seed 两次输出逐字节一致 |
| 3 verifier 独立设计复核、覆盖功能与回归、含正确性、适用时含性能/交互 | a 组正确性对拍（回归口径由 q/i/p/e/f 锁死）；性能断言全部访问模式化；f 组交互 |
| 4 不完整实现与规避测试不通过；不同正确实现均通过 | 三枚 evade 分支各红 2-5 例、四枚变异探针各恰红 1 例；两条结构不同的正确实现均 32/32 |
| 5 来源与授权 | SOURCES.md：全自写合成数据与代码，依赖版本与许可证逐条列出 |

## 9. 边界与修订边界

- 响应结构、列名、校验行为、SEED、行数、`SUB_ROW_HEIGHT/SUB_VIEW_HEIGHT`、testid：不许动。
- `migrations/002_*.sql`、`src/api.ts`、`web/src/StatsPage.tsx` 是实现者文件；其余六分支必须逐字节一致。
- 修订边界：判分只吃 §3.4 上限、§3.5 游标编码、§3.6 indkey 前缀与计划形态、§4 堆采样口径；
  换 SQL 写法、换防抖机制（命令式/effect 声明式）均在边界内（alt-ref 即证明）。
- 判分不承诺绝对毫秒数；换机只承诺访问模式与行数上成立。

## 10. 与竞标承诺的偏差（如实声明）

1. 竞标稿预估「基线前端红约 4/6」，实测基线前端红 **3/6**（f1 挂载次数、f2 空态、
   f6 游标透传在基线本就成立；红的是 f3 防抖、f4 中止、f5 虚拟窗）。
2. 竞标稿写「导出内存阈值 40 MB」，实现收紧为 **32 MB**：工单无内存字面要求，
   40 MB 与基线实测（≈46-50 MB）余量太薄，32 MB 与流式实现（<5 MB）之间留足双向安全距。
   堆增量口径同 §4（间隔采样极差，非端点快照差）：快照差曾测出基线 68 MB 的虚高假值。
3. 构建期修过判分器三处（均先于所有台账，六个分支与克隆复验全部用同一版最终 verifier）：
   pg 对象行模式下 EXPLAIN 取行方式（`rows[0]["QUERY PLAN"]`）、i4/i6 断言极性写反、
   `ANALYZE answers` 从迁移挪到 seed 末尾（迁移期统计为空会让正确实现假红）。
   台账里没有「旧 verifier 的结论」，全部数字出自同一最终版。
4. 两条参考解的面板聚合语句相同（GROUPING SETS 一条）：§3.6 索引契约 + 75% 数据分布
   下这是唯一稳定过 i1/i2/i5 的物理形态（alt 拆 4 条单层聚合实测红三条，见
   `evidence/raw/altref_run1.txt`）。差异收敛到装配层/端点形态/前端机制，如实写进两分支文件头。
