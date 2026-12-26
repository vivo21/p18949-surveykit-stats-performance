// 合成数据灌入（幂等：先 TRUNCATE 再插）。SEED 固定，行数精确：
// 2 租户、300 问卷、4800 题、恰好 400000 作答行（问卷 1 = 300000 行）。
// 每份问卷的提交时间戳取自预生成的随机分钟偏移池，同一问卷内 (submitted_at) 不重复，
// 键集分页游标 (submitted_at,id) 因此语义确定。
import pg from "pg";
const { Client } = pg;

const HOST = process.env.PGHOST || "127.0.0.1";
const PORT = Number(process.env.PGPORT || 5433);
const USER = process.env.PGUSER || "postgres";
const PASSWORD = process.env.PGPASSWORD || "clawhunt123";
const DB = process.env.PGDATABASE || "surveykit";

const SEED = 20261226;
const SURVEY1 = 1;
const S1_QUESTIONS = 198;
const S1_ROWS = 300000;
const S1_RESPONDENTS = 1515;
const TOTAL_ROWS = 400000;

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

const CHANNELS = ["短信", "邮件", "App内嵌", "企业微信", "小程序", "线下问卷机"];
const Q_WORDS = ["满意度", "频次", "偏好", "时段", "渠道", "预算", "体验", "复购", "推荐意愿", "使用场景"];
const DAY0 = Date.UTC(2026, 11, 1); // 2026-12-01T00:00:00Z
const DAY_SPAN = 20; // 12-01 … 12-20

async function insertRows(c, table, cols, rows) {
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000);
    const values = [];
    const tuples = [];
    let p = 0;
    for (const r of chunk) {
      tuples.push("(" + cols.map(() => `$${++p}`).join(",") + ")");
      values.push(...r);
    }
    await c.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${tuples.join(",")}`, values);
  }
}

async function main() {
  const c = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: DB });
  await c.connect();
  await c.query("TRUNCATE answers, options, questions, surveys, tenants RESTART IDENTITY CASCADE");

  await c.query("INSERT INTO tenants (id, name) VALUES (1, '永晴消费研究'), (2, '北岸医疗信息')");

  // ---- 问卷 ----
  const surveys = [];
  for (let id = 1; id <= 300; id++) {
    surveys.push({
      id,
      tenant_id: id <= 200 ? 1 : 2,
      title: id === SURVEY1 ? "2026 冬季消费者洞察" : `行业基线问卷 ${String(id).padStart(3, "0")}`,
      created_at: new Date(DAY0 - (300 - id) * 86400000).toISOString(),
    });
  }
  await insertRows(
    c,
    "surveys",
    ["id", "tenant_id", "title", "created_at"],
    surveys.map((s) => [s.id, s.tenant_id, s.title, s.created_at])
  );

  // ---- 题与选项：问卷 1 固定 198 题（100 single + 40 multi + 28 text + 30 numeric），
  // 其余问卷 15/16 题；总数落在 4800 附近并由校验行如实报告 ----
  const s1Kinds = [];
  for (let i = 0; i < 100; i++) s1Kinds.push("single");
  for (let i = 0; i < 40; i++) s1Kinds.push("multi");
  for (let i = 0; i < 28; i++) s1Kinds.push("text");
  for (let i = 0; i < 30; i++) s1Kinds.push("numeric");

  const questions = [];
  const options = [];
  const questionOf = new Map();
  let qid = 0;
  let oid = 0;
  for (const s of surveys) {
    const list = [];
    const n = s.id === SURVEY1 ? S1_QUESTIONS : int(15, 16);
    for (let pos = 1; pos <= n; pos++) {
      let kind;
      if (s.id === SURVEY1) {
        kind = s1Kinds[(pos * 97) % 198]; // 确定性打散四种题型
      } else {
        const r = rnd();
        kind = r < 0.5 ? "single" : r < 0.72 ? "multi" : r < 0.86 ? "text" : "numeric";
      }
      qid++;
      const q = { id: qid, survey_id: s.id, kind, prompt: `${Q_WORDS[qid % Q_WORDS.length]}评测 ${qid}`, position: pos, opts: [] };
      if (kind === "single" || kind === "multi") {
        const nOpt = kind === "single" ? int(4, 6) : int(5, 7);
        for (let k = 1; k <= nOpt; k++) {
          oid++;
          q.opts.push(oid);
          options.push({ id: oid, question_id: qid, label: `选项${String.fromCharCode(64 + k)}-${qid}`, position: k });
        }
      }
      questions.push(q);
      list.push(q);
    }
    questionOf.set(s.id, list);
  }

  // 问卷 1 保证存在零计数选项：首道单选与首道多选的「最后一个选项」全卷禁止被选中。
  // a3 用例（面板必须显示 count=0 的选项）因此有确定靶子，且行数契约不受影响。
  const s1List = questionOf.get(SURVEY1);
  for (const kind of ["single", "multi"]) {
    const q = s1List.find((x) => x.kind === kind);
    if (!q || q.opts.length < 4) throw new Error(`问卷1 ${kind} 题结构不足以造零计数选项`);
    q.allowed = q.opts.slice(0, -1);
  }
  await insertRows(
    c,
    "questions",
    ["id", "survey_id", "kind", "prompt", "position"],
    questions.map((q) => [q.id, q.survey_id, q.kind, q.prompt, q.position])
  );
  await insertRows(
    c,
    "options",
    ["id", "question_id", "label", "position"],
    options.map((o) => [o.id, o.question_id, o.label, o.position])
  );

  // ---- 每问卷的提交时间戳池：同一问卷内分钟偏移互不相同 ----
  const minutePools = new Map();
  for (let id = 1; id <= 300; id++) {
    const n = id === SURVEY1 ? S1_RESPONDENTS : 40;
    const used = new Set();
    const pool = [];
    for (let k = 0; k < n; k++) {
      let off;
      do {
        off = int(0, DAY_SPAN * 24 * 60 - 1);
      } while (used.has(off));
      used.add(off);
      pool.push(off);
    }
    pool.sort((a, b) => a - b);
    minutePools.set(id, pool);
  }

  // ---- 作答行：总量精确 400000；问卷 1 = 300000，其余按 (300000 余量) 逐份均分 ----
  let answerId = 0;
  const genSurvey = async (sid, want) => {
    const qs = questionOf.get(sid);
    const tenant = sid <= 200 ? 1 : 2;
    const pool = minutePools.get(sid);
    const buf = [];
    let produced = 0;
    let r = 0;
    while (produced < want) {
      const respondent = r + 1;
      const ts = new Date(DAY0 + pool[r % pool.length] * 60000).toISOString();
      const channel = CHANNELS[int(0, 5)];
      let made = 0;
      for (const q of qs) {
        if (produced + made >= want) break;
        if (rnd() >= 0.85) continue;
        const optPool = q.allowed ?? q.opts; // allowed：该题被禁止末选项（造零计数靶子）
        if (q.kind === "single") {
          answerId++;
          made++;
          buf.push([answerId, tenant, sid, q.id, optPool[int(0, optPool.length - 1)], respondent, channel, null, null, ts]);
        } else if (q.kind === "multi") {
          const k = int(1, Math.min(3, optPool.length));
          const picked = new Set();
          while (picked.size < k) picked.add(optPool[int(0, optPool.length - 1)]);
          for (const o of picked) {
            if (produced + made >= want) break;
            answerId++;
            made++;
            buf.push([answerId, tenant, sid, q.id, o, respondent, channel, null, null, ts]);
          }
        } else if (q.kind === "text") {
          answerId++;
          made++;
          buf.push([answerId, tenant, sid, q.id, null, respondent, channel, `回答文本 ${answerId}`, null, ts]);
        } else {
          answerId++;
          made++;
          const nv = (int(100, 1000) / 100).toFixed(2);
          buf.push([answerId, tenant, sid, q.id, null, respondent, channel, null, nv, ts]);
        }
      }
      produced += made;
      r++;
      if (buf.length >= 50000) {
        await insertRows(
          c,
          "answers",
          ["id", "tenant_id", "survey_id", "question_id", "option_id", "respondent", "channel", "text_value", "numeric_value", "submitted_at"],
          buf.splice(0, buf.length)
        );
      }
    }
    if (buf.length) {
      await insertRows(
        c,
        "answers",
        ["id", "tenant_id", "survey_id", "question_id", "option_id", "respondent", "channel", "text_value", "numeric_value", "submitted_at"],
        buf
      );
    }
  };

  await genSurvey(SURVEY1, S1_ROWS);
  let rest = TOTAL_ROWS - S1_ROWS;
  for (let sid = 2; sid <= 300; sid++) {
    const share = Math.floor(rest / (301 - sid));
    await genSurvey(sid, share);
    rest -= share;
  }
  if (rest > 0) await genSurvey(300, rest); // 尾差并入末卷（不会发生：299|100000? 由校验兜底）

  // 灌数后立即 ANALYZE：判分在用例里对「被测实现真实发出的语句」做 EXPLAIN，
  // 若统计信息为空（刚建库），planner 会对 ORDER BY 语句选 Bitmap+Sort，
  // 索引契约用例会在正确实现上假红。生产里等价于 autovacuum 已完成分析。
  await c.query("ANALYZE answers");

  const chk = await c.query(
    `SELECT (SELECT count(*) FROM answers) a,
            (SELECT count(*) FROM answers WHERE survey_id=1) a1,
            (SELECT count(*) FROM questions) q,
            (SELECT count(*) FROM surveys) s`
  );
  console.log(JSON.stringify(chk.rows[0]));
  if (Number(chk.rows[0].a) !== TOTAL_ROWS || Number(chk.rows[0].a1) !== S1_ROWS) {
    throw new Error("合成数据行数偏离");
  }
  await c.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
