// @vitest-environment jsdom
// 组 f（6 例）：StatsPage 契约行为——挂载一次、空态、300ms 防抖、在途取消、
// 虚拟窗（只渲染可视行）、翻页走 base64url 游标。组件 props 与 testid 见 TASK §3.7。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatsPage } from "../web/src/StatsPage";

afterEach(() => {
  cleanup();
});

type Call = {
  url: string;
  signal?: AbortSignal;
  aborted: boolean;
  resolve: (res: Response) => void;
};

function makeMockFetch() {
  const calls: Call[] = [];
  const fetchImpl = ((input: any, init?: { signal?: AbortSignal }) => {
    return new Promise<Response>((resolve, reject) => {
      const c: Call = { url: String(input), signal: init?.signal, aborted: false, resolve };
      calls.push(c);
      if (init?.signal) {
        init.signal.addEventListener("abort", () => {
          c.aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

async function flush(rounds = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  });
}

const sleep = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

const statsBody = {
  survey: { id: 1, title: "面板", createdAt: "2026-11-30T00:00:00.000Z" },
  totalSubmissions: 12,
  questions: [
    { id: 101, kind: "single", prompt: "题一", position: 1, answered: 12, options: [{ id: 201, label: "A", count: 8, percent: 66.67 }], avg: null },
    { id: 102, kind: "numeric", prompt: "题二", position: 2, answered: 12, options: [], avg: "5.30" },
  ],
  daily: [{ date: "2026-12-01", count: 5 }],
};

function subRow(i: number) {
  return {
    id: i,
    respondent: (i % 97) + 1,
    questionId: (i % 198) + 1,
    optionId: null,
    channel: "短信",
    textValue: `文本${i}`,
    numericValue: null,
    submittedAt: "2026-12-05T08:00:00.000Z",
  };
}

const CURSOR1 = Buffer.from("1766016000000|50").toString("base64url"); // TASK §3.5 契约格式

function subsBody(from: number, hasMore: boolean, nextCursor: string | null) {
  const rows = [];
  for (let i = from; i < from + 50; i++) rows.push(subRow(i));
  return { rows, hasMore, nextCursor };
}

const subsCalls = (calls: Call[]) => calls.filter((c) => c.url.includes("/submissions"));
const rowEls = () =>
  Array.from(document.querySelectorAll("[data-testid]")).filter((el) => /^sub-\d+$/.test(el.getAttribute("data-testid") || ""));

function mount() {
  const m = makeMockFetch();
  render(<StatsPage fetchImpl={m.fetchImpl} />);
  const statsCall = m.calls.find((c) => c.url.includes("/stats"))!;
  statsCall.resolve(jsonResponse(statsBody));
  const s = subsCalls(m.calls)[0];
  s.resolve(jsonResponse(subsBody(1, true, CURSOR1)));
  return m;
}

describe("StatsPage 交互契约", () => {
  it("f1 挂载恰好发起两类请求各一次（面板 + 明细首页）", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<StatsPage fetchImpl={fetchImpl} />);
    expect(calls.length, `挂载发出 ${calls.length} 个请求：${calls.map((c) => c.url).join(" | ")}`).toBe(2);
    expect(calls.some((c) => c.url.includes("/stats"))).toBe(true);
    expect(subsCalls(calls).length).toBe(1);
    calls.forEach((c, i) => c.resolve(jsonResponse(i === 0 ? statsBody : subsBody(1, true, "c1"))));
    await flush();
    expect(calls.length).toBe(2);
  });

  it("f2 明细为空时显示空态 sub-empty", async () => {
    const m = makeMockFetch();
    render(<StatsPage fetchImpl={m.fetchImpl} />);
    m.calls.find((c) => c.url.includes("/stats"))!.resolve(jsonResponse(statsBody));
    subsCalls(m.calls)[0].resolve(jsonResponse({ rows: [], hasMore: false, nextCursor: null }));
    await flush();
    expect(document.querySelector('[data-testid="sub-empty"]')).toBeTruthy();
  });

  it("f3 筛选输入 300ms 防抖：连打三键只追加一次请求", async () => {
    const m = mount();
    await flush();
    const before = subsCalls(m.calls).length;
    const input = document.querySelector('[data-testid="filter-input"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.change(input, { target: { value: "123" } });
    await sleep(120);
    expect(subsCalls(m.calls).length, "防抖窗口内不应发出请求").toBe(before);
    await sleep(400);
    const extra = subsCalls(m.calls).slice(before);
    expect(extra.length, "防抖后应只发一个请求").toBe(1);
    expect(decodeURIComponent(extra[0].url)).toContain("respondent=123");
  });

  it("f4 筛选变化立即中止在途明细请求（AbortController）", async () => {
    const m = mount();
    await flush();
    fireEvent.click(document.querySelector('[data-testid="load-more"]')!);
    const inflight = subsCalls(m.calls).slice(-1)[0];
    expect(inflight.url, "加载更多应发生在途请求").toBeTruthy();
    fireEvent.change(document.querySelector('[data-testid="filter-input"]')!, { target: { value: "7" } });
    await flush();
    expect(inflight.signal, "明细请求必须挂 AbortController signal").toBeTruthy();
    expect(inflight.aborted, "筛选变化须立即中止在途明细请求").toBe(true);
  });

  it("f5 已加载 50 行时可视窗只渲染 10-18 行", async () => {
    mount();
    await flush();
    const n = rowEls().length;
    expect(n, `DOM 内明细行 ${n} 条，虚拟窗应只渲染可视范围`).toBeLessThanOrEqual(18);
    expect(n).toBeGreaterThanOrEqual(10);
  });

  it("f6 翻页请求原样透传上页 nextCursor 游标，不自行拼页码", async () => {
    const m = mount();
    await flush();
    fireEvent.click(document.querySelector('[data-testid="load-more"]')!);
    const c = subsCalls(m.calls).slice(-1)[0];
    const u = new URL(c.url, "http://x");
    const after = u.searchParams.get("after");
    expect(after, "翻页请求必须带 after 参数").toBe(CURSOR1);
    expect(u.searchParams.get("page"), "UI 不得自造 page 参数").toBeNull();
    const decoded = Buffer.from(after!, "base64url").toString("utf-8");
    expect(decoded, `游标应形如 epoch_ms|answer_id，实得 ${decoded}`).toMatch(/^\d+\|\d+$/);
  });
});
