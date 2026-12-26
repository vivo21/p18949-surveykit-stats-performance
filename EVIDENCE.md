# 证据链（EVIDENCE）

所有台账为 `verifier/run.sh` 原始 stdout（含 ANSI 色码）存于 `evidence/raw/`；
本文引用其剥码后的计数与断言行。任何数字都能在同目录文件里 grep 到。

## 0. 环境台账

| 项 | 值 |
| --- | --- |
| OS | Windows 11 x64（bash/Git Bash 执行） |
| Node | v22.23.4（npm 10.9.9） |
| PostgreSQL | 17.6 @ 127.0.0.1:5433（本地专用测试实例） |
| vitest | 2.1.8（六文件串行，fileParallelism=false） |
| 判分日期 | 2026-12-26（UTC） |

## 1. 全新空目录 clone 复验（AC2「独立启动并稳定复现」）

`git clone -b main` 到空目录 → `npm ci`（根）→ `npm --prefix web ci` →
`npm run web:build`（`dist/assets/index-D2lo_-1d.js` 144.42 kB / gzip 46.74 kB）→
`bash verifier/run.sh`，仅依赖 5433 上的 PostgreSQL：

| 步骤 | 结果 | 台账 |
| --- | --- | --- |
| 基线（main） | **25 F / 7 G**（与主 worktree 台账一致） | `raw/clone_baseline.txt` |
| `git apply solution/optimize.patch` | **32/32** | `raw/clone_solution_patch.txt` |
| `git apply alt/fix.patch` | **32/32** | `raw/clone_alt_patch.txt` |
| `git apply evidence/evasion/evade-1.patch` | 5 F：恰 {q1,q2,q3,i1,i5} | `raw/clone_evade1_patch.txt` |
| seed 两次 | 输出逐字节一致（400000/300000/4833/300） | `raw/seed_stability.txt` |

## 2. 六分支台账（同一版最终 verifier）

| 分支 | 结论 | 红区（id 级） | 台账 |
| --- | --- | --- | --- |
| main | 25 F / 7 G | 绿锚 {a1,p4,q5,q7,f1,f2,f6}，其余 25 例全红 | `raw/baseline_ledger.txt`（另有 run2/run3 三次同数） |
| solution-ref | 32/32 | — | `raw/solution_run4.txt` |
| alt-ref | 32/32 | — | `raw/altref_run2.txt` |
| evade-1 | 27/32 | q1(400 条),q2(199),q3(3),i1,i5 | `raw/evade1_run.txt` |
| evade-2 | 30/32 | i2,i3 | `raw/evade2_run.txt` |
| evade-3 | 30/32 | e2(84,802,720 B),i6 | `raw/evade3_run.txt` |

构建迭代过程的台账如实保留、不参与结论：`solution_run1..3`（修 e1 表头拆块、
i4/i6 极性前的失败记录）、`altref_run1`（alt 首版拆 4 条单层聚合，红 {i1,i2,i5}，
促成 TASK §10.4 的收敛说明）。**上表结论全部出自最终版 verifier**——最硬的交叉
证据是 §1：全新 clone + 最终 verifier 复现出与主 worktree 完全相同的 25 F / 7 G。

基线关键指纹（`raw/baseline_ledger.txt`，断言原文）：

```
q1 expected 203 to be less than or equal to 4        ← 面板 203 条 SQL
q2 expected 199 to be 1 / q3 expected 3 to be 1 / q4 143≤3 / q6 62≤2
a2 多选题 answered: expected 2505 to be 1257          ← 分母用了行数
a3 零计数选项 6 必须出现: expected undefined to be truthy
a4 均值: expected '5.5275239616613419' to be '5.53'   ← 未定点化
a5 daily 7 天倒序 vs oracle 20 天升序
a6 题目 30 渠道 App内嵌: expected 401 to be 201        ← 交叉表去重口径
e1 导出 sha256 不一致（01cba56b… vs 43f719ee…）
e2 expected 49500584 to be less than 33554432          ← 全表缓冲
e3 导出 SQL 61 条 ≤2 / p1 游标解不出 / p2 p3 422
i1 i5 Seq Scan(date_trunc 语句) / i3 COUNT 语句无索引 / i4 计划含 Sort / i6 无 stream
f3 每键发请求(4 vs 1) / f4 无 AbortController / f5 DOM 50 行
```

## 3. 四枚变异探针（solution-ref 上逐枚施加，探针间工作区还原）

| 探针 | 改动 | 结果（恰红） | 台账 |
| --- | --- | --- | --- |
| P1 | percent 分母改行数 | **a2**（17.01 vs 33.89，多选分母砍半特征） | `raw/probe_p1_percent_rows_denom.txt` |
| P2 | `nextCursor: null` | **p1** | `raw/probe_p2_nextcursor_null.txt` |
| P3 | ix1 列序→(question_id,option_id,survey_id) | **i2**（planner 仍走 ix1 IOS，i1/i5 抓不到——前缀契约必须独立存在） | `raw/probe_p3_ix1_prefix_wrong.txt` |
| P4 | CSV 无条件加引号 | **e1**（sha256 失配） | `raw/probe_p4_csv_always_quote.txt` |

每枚探针均 31/32 其余全绿，判分定位到例级，不是全红吓阻。
（P4 首跑曾因 P3 未还原而污染为 2 红，已还原后重跑干净轮；文件即干净轮。）

## 4. verifier 未被篡改（六分支逐字节一致）

主 worktree 内对六分支 `git ls-tree -r` 比较：排除三个分支自有文件
（`src/api.ts`、`web/src/StatsPage.tsx`、`migrations/002_surveykit_indexes.sql`）后，
**文件清单与全部 blob 哈希逐分支相同**（含整个 `verifier/`、`src/db.ts` 观测层、
`src/main.ts`、`server.js`、`scripts/migrate.js`、`scripts/seed.mjs`、
`migrations/001_surveykit.sql`、`vitest.config.ts`、lock 文件）。

判分器每轮 `DROP DATABASE` 重建：防上一分支索引残留让未建索引实现误过 i 组
（evade-2 正是靠这条才只红 i2/i3 而非全绿假过）。

三个分支自有文件的 blob 哈希（git，六分支交叉）：

| 分支 | src/api.ts | web/src/StatsPage.tsx | migrations/002 |
| --- | --- | --- | --- |
| main | b5e02f750089 | 72e7313b0de1 | a51fd9b7ec1b |
| solution-ref | 2a70105e46fe | a8bfc43329c2 | 0a6a752b5f72 |
| alt-ref | 85f8111db2e6 | 94e690dc9805 | 0a6a752b5f72 |
| evade-1 | 89da25c8ac63 | a8bfc43329c2 | 0a6a752b5f72 |
| evade-2 | 2a70105e46fe | a8bfc43329c2 | 311d8b650bb5 |
| evade-3 | eaacd401a8a8 | a8bfc43329c2 | 0a6a752b5f72 |

读法：evade-2 的 api.ts 与 solution-ref **同一 blob**（只坏在迁移/索引形状）；
evade-1/2/3 的前端与 solution-ref 同一 blob（规避只在后端单点）——
每枚规避样本恰好只动一个维度，红区才可归因。

## 5. 同机实测参考（非判分口径；`evidence/runtime/bench.mjs` 可重跑）

空库重建→起服→掐表（`raw/bench_three_branches.txt`）：

| 分支 | 面板 stats | 明细深页(61) | 导出墙钟 | 导出堆增量 |
| --- | --- | --- | --- | --- |
| main | 9230 ms | 107 ms | 7551 ms | 59.6 MB |
| solution-ref | 532 ms | 2 ms | 1297 ms | 13.7 MB |
| alt-ref | 614 ms | 2 ms | 1296 ms | 16.9 MB |

判分不吃这些毫秒；它们只说明数量级方向。堆增量在 verifier 内同样以 e2 断言
（<32 MB），bench 里 13.7-16.9 MB 与判分轮 <5 MB 的差值来自同机负载抖动，
均在阈值内且离阈值 ≥2 倍——见 §9。

## 6. 文本纪律扫描

六分支 `git grep -inE "placeholder|占位|lorem|todo|fixme|tbd"`：命中仅两类，
均非占位内容——① HTML 属性 `placeholder="按提交编号筛选"`（真实交互文案）；
② lockfile 完整性哈希字符串的巧合子串。函数名、测试名、注释无占位词。

## 7. 完整性清单（对照工单 AC1）

- 任务说明：`TASK.md`（契约含响应/校验/游标/索引 indkey/堆口径/32 例总表/偏差声明）
- 初始 workspace：`main` 分支（模块/依赖/业务数据/观测层齐全）
- 参考解：`solution-ref`、`alt-ref`（结构对照面：聚合装配方向、端点查询形态、防抖机制）
- 规避样本：`evade-1/2/3`（各红 2-5 例、互不重叠的定位）
- 变异探针：4 枚（例级定位，见 §3）
- verifier：`verifier/`（oracle 独立计算；harness 六分支一致）
- 补丁：`solution/optimize.patch`、`alt/fix.patch`、`evidence/evasion/evade-*.patch`
- 来源与授权：`SOURCES.md`；构建轨迹：`trajectory.md`；自查：`SELF-CHECK.md`

## 8. 分支头（写稿时刻；最终以 `git branch -v` 为准）

```
main         35fad24   solution-ref f65d924   alt-ref 50c0d25
evade-1      b036c39   evade-2    e15f9e1    evade-3 8c2dfbb
```

（docs+patches+evidence 提交后、MANIFEST 提交前；文档提交在每个分支之上各加一枚，
内容相同。代码分支头：main 7124cb3 / solution d4c2afe / alt 67502ba /
evade-1 ac068ec / evade-2 59dbef6 / evade-3 ea2ab82。）

## 9. 已知噪音与如实说明

- **堆增量抖动**：基线 e2 三次测得 49,500,584 / 68,235,152（旧快照口径，已弃用）/
  59.6 MB（bench），均 >32 MB 阈值 ≥1.5 倍；流式实现 4 次测得 3.1-16.9 MB，均 <32 MB
  且 <阈值一半。方向稳定，绝对值随同机负载波动，故判分只写「间隔采样极差 < 32 MB」。
- **计划稳定性**：GROUPING SETS→ix1 Index Only Scan 连测 3 次 EXPLAIN 同 plan
  （构建会话内记录）；seed 末尾 `ANALYZE answers` 保证统计在场。若换机 random_page_cost
  差异导致计划翻转，i 组会红——这是索引契约的物理前提，TASK §3.6 已写明前提与实测。
- **vitest ANSI**：`evidence/raw/*.txt` 保留终端色码，剥码命令 `sed 's/\x1b\[[0-9;]*m//g'`。
- P4 探针首跑污染轮未存档（见 §3 括注），存档的均为干净轮。
