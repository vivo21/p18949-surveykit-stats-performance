# 自查报告（R1 冻结前）— p18949 surveykit 统计面板性能题包

## 1. 测试真能拦住缺陷吗？（拿坏实现跑新测试）

- **基线坏实现跑全套判分**：25 F / 7 G（三次同数；全新 clone 独立复现）。
  7 个绿锚（a1,p4,q5,q7,f1,f2,f6）都是基线恰好成立的口径，证明判分不是「全红吓阻」。
- **三枚规避样本**：语义正确但各有一处性能偷工，分别被 {q1,q2,q3,i1,i5}、{i2,i3}、
  {e2,i6} 精确抓住，其余 27-30 例全绿——定位到手法级。
- **四枚变异探针**（solution-ref 上单点变异）：每枚恰红 1 例
  （a2/p1/i2/e1），其余全绿。特别是 P3（ix1 列序换错）：planner 仍走 ix1，
  i1/i5 都抓不到，唯 i2 前缀契约抓到——证明 i2 不是冗余用例。

## 2. 期望值是否由实现自证生成？

- a 组：oracle 是测试文件里手写 SQL（`COUNT(DISTINCT respondent)`、`to_char(ROUND(AVG…))`、
  `date_trunc` 分组），先于实现写定；面板 JSON 与 oracle 逐字段对拍。
- e1：期望 CSV 由 harness 手写 `csvAnswer/csvCell`（最小引号 + LF）从库直接拼出，
  与被测实现的写盘字节无代码共享；e1 变异探针（P4）能翻红，证明对拍不是自洽循环。
- p1：页序列期望直接由 SQL `ORDER BY submitted_at,id LIMIT/OFFSET` 生成；
  游标编码期望是 harness 手写 `base64url("ms|id")`。
- i 组：期望=「实现真实发出的语句」的计划形态，语句文本来自观测层捕获而非测试臆造。

## 3. 第三方公开口径交叉校验

- `GROUPING()/GROUPING SETS/INCLUDE 索引/行构造器比较`语义按 PostgreSQL 17.6 实测计划验证
  （EXPLAIN 原文在台账；计划稳定性连测 3 次一致）。
- 键集分页 `(a,b)>($1,$2) ORDER BY a,b` + `LIMIT n+1` 判 hasMore 是公开通用模式；
  base64url 游标符合 RFC 4648 url-safe 字母表。
- 无 AVX/硬件相关断言；判分只依赖 PG 与 Node 标准语义。

## 4. 逐字节一致与全新 clone

- 六分支排除三个实现自有文件后，文件清单与全部 blob 哈希一致（`git ls-tree -r` 对比）。
- 全新空目录 clone → `npm ci` → `run.sh`：25F/7G；apply solution/alt 补丁各自 32/32；
  apply evade-1 恰红其五例（台账 EVIDENCE §1）。
- seed 两次输出逐字节一致（行数契约 400000/300000/4833/300）。

## 5. 自述数字与实测一致

TASK/README/EVIDENCE 引用的每个数字（203/199/3/143/62、2505vs1257、5.5275…、
401vs201、49500584、84802720、17.01vs33.89、bench 三行）均可在 `evidence/raw/`
原文 grep 到；分支头以 `git branch -v` 为准。本文写作时再次回读：全部命中。

## 6. 文本纪律

六分支禁词扫描通过；仅存 HTML `placeholder` 属性与 lockfile 哈希巧合两类合法命中
（明细见 EVIDENCE §6）。无「待补/后续实现」型注释。

## 7. 与竞标/规格承诺的偏差（均已写入 TASK §10）

1. 前端基线红 3/6（预估 4/6）；2. e2 阈值 40→32 MB 且口径改间隔采样极差；
3. 判分器构建期修三处（EXPLAIN 取行、i4/i6 极性、ANALYZE 挪 seed），所有结论台账
   出自修复后同一版，clone 复验独立佐证；4. 两参考解面板聚合语句相同（物理收敛），
   差异面如实限定在装配/端点/前端。

## 8. 已知风险与噪音（如实）

- i 组把「计划形态」写成契约，代价是换机成本模型（random_page_cost、VM 状态）可能
  翻转计划；已用 seed 末尾 ANALYZE、每轮空库重建、TASK §3.6 前提说明压到可复现。
- e2 绝对值随同机负载 ±3x 抖动，但基线/流式两侧离阈值都 ≥1.5 倍，方向稳定。
- f3 用真实计时器（300ms 防抖，测 120/400ms 两点），窗口余量 20%+；极端 CI 抖动
  可能误红，本包不承诺容器环境判分，仅承诺本机与同构 Windows/Linux+PG17。
