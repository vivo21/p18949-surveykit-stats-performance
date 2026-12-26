// 判分编排：空库重建 → 迁移 → 灌合成数据 → 起被测服务 → 就绪标记。
// 判分账自含环境准备：全新 clone 只需 PostgreSQL 在 5433，run.sh 就能跑。
// 每次先删库重建：迁移是 IF NOT EXISTS 增量式，若沿用旧库，上一次运行或别的实现建的索引会残留，
// 让没有建索引的实现误过索引与执行计划检查。
import { spawnSync } from "node:child_process";
import { DB, PG, PORT, adminConn, startServer, stopServer, waitPort } from "./harness";

function sh(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, {
    cwd: process.cwd(),
    shell: true,
    encoding: "utf8",
    timeout: 180000,
    env: {
      ...process.env,
      PGHOST: PG.host,
      PGPORT: String(PG.port),
      PGUSER: PG.user,
      PGPASSWORD: PG.password,
      PGDATABASE: DB,
    },
  });
  if ((r.status ?? -1) !== 0) throw new Error(`${cmd} ${args.join(" ")} 失败：${r.stdout}\n${r.stderr}`);
}

export default async function setup({ provide }: { provide: (key: string, value: unknown) => void }) {
  const admin = adminConn();
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();

  sh("node", ["scripts/migrate.js"]);
  sh("node", ["scripts/seed.mjs"]);

  const child = await startServer(PORT);
  if (!(await waitPort(PORT, true, 30000))) throw new Error("被测服务未能启动（端口未监听）");

  provide("ready", { port: PORT, node: process.version });

  return async () => {
    await stopServer(child, PORT);
  };
}
