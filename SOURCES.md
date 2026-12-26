# 来源与授权说明（SOURCES）

## 1. 自写内容

题面（TASK.md）、基线代码（`main`）、两条参考解与三个规避样本、verifier 全部 32 例、
合成数据生成器（`scripts/seed.mjs`）、文档与证据 —— 全部为本次交付自写，
无复制的外部代码。数据为程序化合成（SEED=20261226 确定性），不含任何真实生产数据、
个人信息或凭证。

## 2. 第三方依赖与许可证（读自本机安装版本的 package.json）

运行时：

| 包 | 版本 | 许可证 |
| --- | --- | --- |
| express | 5.1.0 | MIT |
| pg | 8.13.1 | MIT |
| pg-cursor | 2.22.1 | MIT |
| react / react-dom | 18.3.1 | MIT |

开发/判分：

| 包 | 版本 | 许可证 |
| --- | --- | --- |
| vitest | 2.1.8 | MIT |
| tsx | 4.19.2 | MIT |
| typescript | 5.7.2 | Apache-2.0 |
| jsdom | 25.0.1 | MIT |
| @testing-library/react | 16.1.0 | MIT |
| @testing-library/dom | 10.4.0 | MIT |
| vite | 5.4.11 | MIT |
| @vitejs/plugin-react | 4.3.4 | MIT |

（直接依赖列全；传递依赖版本以 `package-lock.json` 锁定为准。）

## 3. 数据与凭证

- 唯一「凭证」是本地测试库口令 `clawhunt123`（`127.0.0.1:5433`），仅用于本机复现，
  不是任何真实系统凭据；题目不含外网调用。
- `answers` 400,000 行、300 份问卷、4,833 题、198 题固定结构全部由 seed 生成，
  两次 seed 输出逐字节一致（`evidence/raw/seed_stability.txt`）。

## 4. 授权声明

交付物整体（代码、数据生成器、判分器、文档）按工单要求授权：可对外交付、
可改写加工、授权覆盖 AI 模型训练与评测。第三方依赖保持各自原许可证，
未做任何再分发（以 npm 安装获取）。
