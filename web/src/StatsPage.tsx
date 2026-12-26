// 问卷统计面板 —— 参考解二前端（alt-ref）。
// 与参考解一同样修复 TASK §3.7 四个缺陷，但防抖挂在「筛选状态的 effect」上：
// 输入只 setFilter，防抖计时与在途中止由 effect 的调度/清理完成（声明式），
// 而不是在事件回调里手动管理计时器（命令式）。虚拟窗 overscan 取 3 行。
// testid 与组件 props 契约不得改动。
import { useEffect, useRef, useState } from "react";

export const SUB_ROW_HEIGHT = 36;
export const SUB_VIEW_HEIGHT = 360;
const OVERSCAN_ROWS = 3;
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

  // 挂载：面板 + 明细首页各一次；防抖路径不参与首屏（首屏不等 300ms）。
  useEffect(() => {
    doFetch("/api/surveys/1/stats")
      .then((r) => r.json())
      .then(setStats);
    fetchSubs(null, "", false);
    return () => abortInflight();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // filter 变化：中止立即发生在 effect 体（同步于本次渲染提交），
  // 新请求由 300ms 定时器发出；effect 重跑前的 cleanup 取消未到期定时器，
  // 连打三键只剩最后一个值触发的一次请求。初值跳过（首屏已在挂载 effect 取过）。
  const firstRenderRef = useRef(true);
  useEffect(() => {
    if (firstRenderRef.current) {
      firstRenderRef.current = false;
      return;
    }
    abortInflight();
    const timer = setTimeout(() => fetchSubs(null, filter, false), DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  const onFilter = (v: string) => setFilter(v);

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
