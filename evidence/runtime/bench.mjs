// 同机实测参考（非判分口径）：对每个分支做「空库重建 → migrate → seed → 起服 →
// 掐表测三个代表端点 + 导出堆增量」。数字只用于说明数量级差异，判分不依赖它们。
// 用法：node evidence/runtime/bench.mjs   （在题包根目录）
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";

const PG = { host: "127.0.0.1", port: 5433, user: "postgres", password: "clawhunt123" };
const DB = "surveykit";
const PORT = 8157;
const BASE = `http://127.0.0.1:${PORT}`;

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { shell: true, encoding: "utf8", timeout: 180000, env: { ...process.env, PGHOST: PG.host, PGPORT: PG.port, PGUSER: PG.user, PGPASSWORD: PG.password, PGDATABASE: DB } });
  if ((r.status ?? -1) !== 0) throw new Error(`${cmd} ${args.join(" ")}:\n${r.stdout}\n${r.stderr}`);
}
const { Client } = await import("pg").then((m) => m.default);
const admin = new Client({ ...PG, database: "postgres" });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${DB}`);
await admin.end();
sh("node", ["scripts/migrate.js"]);
sh("node", ["scripts/seed.mjs"]);

const child = spawn(process.execPath, ["server.js", `--port=${PORT}`], {
  env: { ...process.env, PGHOST: PG.host, PGPORT: PG.port, PGUSER: PG.user, PGPASSWORD: PG.password, PGDATABASE: DB },
  stdio: "ignore",
});
for (;;) {
  const open = await new Promise((res) => {
    const s = net.connect({ host: "127.0.0.1", port: PORT });
    s.on("connect", () => { s.destroy(); res(true); });
    s.on("error", () => res(false));
    s.setTimeout(300, () => { s.destroy(); res(false); });
  });
  if (open) break;
  await new Promise((r) => setTimeout(r, 200));
}

async function timed(path) {
  const t0 = performance.now();
  const r = await fetch(`${BASE}${path}`);
  const text = await r.text();
  return { ms: Math.round(performance.now() - t0), bytes: text.length, status: r.status };
}

const out = {};
out.stats = await timed("/api/surveys/1/stats");
out.page1 = await timed("/api/surveys/1/submissions?limit=50");
// 深页：走游标（解法）或 OFFSET（基线本就慢，游标是唯一契约路径）
const c1 = await fetch(`${BASE}/api/surveys/1/submissions?limit=50`).then((r) => r.json());
let cursor = c1.nextCursor;
for (let i = 1; i < 60 && cursor; i++) {
  const d = await fetch(`${BASE}/api/surveys/1/submissions?limit=50&after=${encodeURIComponent(cursor)}`).then((r) => r.json());
  cursor = d.nextCursor;
}
out.page60 = cursor ? await timed(`/api/surveys/1/submissions?limit=50&after=${encodeURIComponent(cursor)}`) : { ms: null, note: "游标链断裂（基线 nextCursor 不可续）" };
const e0 = performance.now();
const exp = await fetch(`${BASE}/api/surveys/1/export`);
const expLen = (await exp.text()).length;
out.export = { ms: Math.round(performance.now() - e0), bytes: expLen };
out.exportHeapDeltaMB = +(await fetch(`${BASE}/api/__diag/mem`).then((r) => r.json())).exportHeapDelta / 1048576;

console.log(JSON.stringify(out));
child.kill();
