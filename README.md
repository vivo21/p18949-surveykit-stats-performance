# 问卷统计面板（surveykit）：React + Node 聚合性能优化题包

工单 p18949（B5 性能优化·React + Node·专家）。一道完整题：任务说明（TASK.md）、
初始 workspace（`main` 分支）、两条结构不同的参考解、三个规避样本、四枚变异探针、
32 例程序化判分器（verifier）。

## 分支一览

| 分支 | 角色 | verifier（32 例） |
| --- | --- | --- |
| `main` | 基线现场：N+1 聚合、OFFSET 翻页、缓冲导出、裸输入前端 | 25 F / 7 G |
| `solution-ref` | 参考解一（GROUPING SETS + 键集 + stream + 命令式防抖） | 32/32 |
| `alt-ref` | 参考解二（装配相反 + SubPlan + LATERAL + effect 防抖） | 32/32 |
| `evade-1` | 语义对但按题循环（N+1） | 红 {q1,q2,q3,i1,i5} |
| `evade-2` | 索引建了但列序/形状不合契约 | 红 {i2,i3} |
| `evade-3` | 字节对但导出全表缓冲 | 红 {e2,i6} |

分支间只有三个文件不同：`src/api.ts`、`web/src/StatsPage.tsx`、
`migrations/002_surveykit_indexes.sql`；其余（含整个 `verifier/`、观测层 `src/db.ts`、
`server.js`、`scripts/`、`migrations/001_*`）六分支逐字节一致。

`solution/optimize.patch`、`alt/fix.patch`、`evidence/evasion/evade-*.patch`
是 `git diff main <branch>` 的补丁形式，可在 main 的干净工作区直接 `git apply`。

## 本机启动

前置：Node ≥20（本机 22.23.4）、PostgreSQL 17（本机 17.6，`127.0.0.1:5433`，
`postgres/clawhunt123`）、npm。

```bash
npm ci && npm --prefix web ci
npm run server        # 8152；先 npm run migrate && npm run seed（或让判分编排自动做）
```

## 运行判分器

```bash
bash verifier/run.sh
```

无人值守：自动 `DROP DATABASE` 重建 → migrate → seed（SEED=20261226，行数硬校验）→
起被测服务 → 六文件串行跑 32 例 → 停服清理。全新 clone 只需一个 5433 的 PostgreSQL。

## 目录

- `TASK.md` 题面（契约全在此：响应/校验/游标编码/索引 indkey/堆采样口径/32 例总表）
- `EVIDENCE.md` 证据链（环境、clone 复验、全部台账、探针、逐字节一致性）
- `SELF-CHECK.md` R1 自查（测试拦得住缺陷吗 / 期望值自证吗 / 数字对得上吗）
- `SOURCES.md` 来源与授权
- `trajectory.md` 构建轨迹（判分口径如何被实测推着收口）
- `verifier/` 判分器（harness：观测层回读、oracle SQL、手写 CSV、EXPLAIN 工具）
- `evidence/raw/` 全部原始台账（ANSI 原样）、`evidence/evasion/` 规避补丁
- `web/` React 前端（判分的 f 组直接 import `web/src/StatsPage.tsx`，jsdom）
