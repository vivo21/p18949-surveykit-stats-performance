// 问卷统计面板 —— 基线前端。
// 刻意保留的交互缺陷（TASK §3.7）：筛选输入即时发请求（无防抖）、不取消在途旧请求、
// 明细把已加载行全部渲染进 DOM（无虚拟窗）、翻页游标是页码而非 (submitted_at,id) 编码。
// testid 与组件 props 契约不得改动。
import { useEffect, useState } from "react";

export const SUB_ROW_HEIGHT = 36;
export const SUB_VIEW_HEIGHT = 360;

export interface SubRow {
  id: number;
  respondent: number;
  questionId: number;
  optionId: number | null;
  channel: string;
  textValue: string | null;
  numericValue: string | null;
  submittedAt: string;
}

interface StatsPageProps {
  fetchImpl?: typeof fetch;
}

export function StatsPage({ fetchImpl }: StatsPageProps) {
  const doFetch: typeof fetch = (input, init) => (fetchImpl ?? fetch)(input as any, init);
  const [stats, setStats] = useState<any>(null);
  const [rows, setRows] = useState<SubRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    doFetch("/api/surveys/1/stats")
      .then((r) => r.json())
      .then(setStats);
    doFetch("/api/surveys/1/submissions?limit=50")
      .then((r) => r.json())
      .then((d) => {
        setRows(d.rows);
        setHasMore(d.hasMore);
        setCursor(d.nextCursor);
      });
  }, []);

  const subsUrl = (after: string | null, respondent: string): string => {
    const base = `/api/surveys/1/submissions?limit=50`;
    const cf = respondent !== "" && /^\d+$/.test(respondent) ? `&respondent=${encodeURIComponent(respondent)}` : "";
    return after ? `${base}&after=${encodeURIComponent(after)}${cf}` : `${base}${cf}`;
  };

  const onFilter = (v: string) => {
    setFilter(v);
    // 基线缺陷：每次击键立即请求，且不中止在途请求
    doFetch(subsUrl(null, v))
      .then((r) => r.json())
      .then((d) => {
        setRows(d.rows);
        setHasMore(d.hasMore);
        setCursor(d.nextCursor);
      });
  };

  const loadMore = () => {
    if (!hasMore || cursor === null) return;
    doFetch(subsUrl(cursor, filter))
      .then((r) => r.json())
      .then((d) => {
        setRows((rs) => rs.concat(d.rows));
        setHasMore(d.hasMore);
        setCursor(d.nextCursor);
      });
  };

  return (
    <div className="stats-page" data-testid="stats-root">
      <h1>{stats ? stats.survey.title : "加载中…"}</h1>
      {stats && (
        <div>
          <p data-testid="total-submissions">提交数：{stats.totalSubmissions}</p>
          {stats.questions.map((q: any) => (
            <section key={q.id} data-testid={`q-${q.id}`}>
              <h3>
                {q.position}. {q.prompt}（{q.kind}，{q.answered}）
              </h3>
              <ul>
                {q.options.map((o: any) => (
                  <li key={o.id} data-testid={`opt-${o.id}`}>
                    {o.label}：{o.count}（{o.percent}%）
                  </li>
                ))}
                {q.avg !== null && <li>均值：{q.avg}</li>}
              </ul>
            </section>
          ))}
        </div>
      )}
      <h2>作答明细</h2>
      <input data-testid="filter-input" value={filter} placeholder="按提交编号筛选" onChange={(e) => onFilter(e.target.value)} />
      <div data-testid="sub-viewport" style={{ height: SUB_VIEW_HEIGHT, overflowY: "auto" }}>
        {rows.map((r) => (
          <div key={r.id} data-testid={`sub-${r.id}`} style={{ height: SUB_ROW_HEIGHT, lineHeight: `${SUB_ROW_HEIGHT}px` }}>
            {r.id} · {r.respondent} · {r.questionId} · {r.channel} · {r.submittedAt}
          </div>
        ))}
      </div>
      {rows.length === 0 && <div data-testid="sub-empty">暂无明细</div>}
      {hasMore && <button data-testid="load-more" onClick={loadMore}>加载更多</button>}
    </div>
  );
}
