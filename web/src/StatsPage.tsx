// 问卷统计面板 —— 参考解一前端（solution-ref）。
// 修复 TASK §3.7 的四个交互缺陷：筛选输入 300ms 防抖、筛选变化立即中止在途明细请求、
// 明细虚拟窗（只渲染可视范围 ±2 行）、翻页原样透传服务端 nextCursor（base64url 游标）。
// testid 与组件 props 契约不得改动。
import { useEffect, useRef, useState } from "react";

export const SUB_ROW_HEIGHT = 36;
export const SUB_VIEW_HEIGHT = 360;
const OVERSCAN_ROWS = 2;
const DEBOUNCE_MS = 300;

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
  const [scrollTop, setScrollTop] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const abortInflight = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const subsUrl = (after: string | null, respondent: string): string => {
    const base = `/api/surveys/1/submissions?limit=50`;
    const cf = respondent !== "" && /^\d+$/.test(respondent) ? `&respondent=${encodeURIComponent(respondent)}` : "";
    return after ? `${base}&after=${encodeURIComponent(after)}${cf}` : `${base}${cf}`;
  };

  // append=false：筛选/首屏（整表替换）；append=true：加载更多（游标续拉）。
  const fetchSubs = (after: string | null, respondent: string, append: boolean) => {
    abortInflight();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    doFetch(subsUrl(after, respondent), { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d) => {
        if (ctrl.signal.aborted) return;
        if (append) setRows((rs) => rs.concat(d.rows));
        else setRows(d.rows);
        setHasMore(d.hasMore);
        setCursor(d.nextCursor);
      })
      .catch(() => {
        // AbortError 属预期路径（新筛选取代旧请求），其余错误由空态兜底
      });
  };

  useEffect(() => {
    doFetch("/api/surveys/1/stats")
      .then((r) => r.json())
      .then(setStats);
    fetchSubs(null, "", false);
    return () => {
      abortInflight();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onFilter = (v: string) => {
    setFilter(v);
    // 旧请求立即中止；新请求等输入停顿 300ms 后只发一次
    abortInflight();
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => fetchSubs(null, v, false), DEBOUNCE_MS);
  };

  const loadMore = () => {
    if (!hasMore || cursor === null) return;
    fetchSubs(cursor, filter, true);
  };

  const start = Math.floor(scrollTop / SUB_ROW_HEIGHT);
  const end = Math.min(rows.length, start + Math.ceil(SUB_VIEW_HEIGHT / SUB_ROW_HEIGHT) + OVERSCAN_ROWS);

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
      <div
        data-testid="sub-viewport"
        style={{ height: SUB_VIEW_HEIGHT, overflowY: "auto" }}
        onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
      >
        <div style={{ height: start * SUB_ROW_HEIGHT }} />
        {rows.slice(start, end).map((r) => (
          <div key={r.id} data-testid={`sub-${r.id}`} style={{ height: SUB_ROW_HEIGHT, lineHeight: `${SUB_ROW_HEIGHT}px` }}>
            {r.id} · {r.respondent} · {r.questionId} · {r.channel} · {r.submittedAt}
          </div>
        ))}
        <div style={{ height: Math.max(0, rows.length - end) * SUB_ROW_HEIGHT }} />
      </div>
      {rows.length === 0 && <div data-testid="sub-empty">暂无明细</div>}
      {hasMore && <button data-testid="load-more" onClick={loadMore}>加载更多</button>}
    </div>
  );
}
