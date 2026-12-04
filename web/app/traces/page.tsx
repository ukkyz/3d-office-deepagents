"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getJson, sendJson } from "../../lib/api";

type Trace = {
  id: number;
  at: string;
  kind: string;
  agentId: string | null;
  scope: string | null;
  ref: string | null;
  provider: string;
  model: string;
  baseUrl: string | null;
  requestHeaders: Record<string, string>;
  requestBody: unknown;
  responseBody: unknown;
  status: number | null;
  ok: boolean;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  error: string | null;
};

const tokens = (value: number | null) => (value === null ? "—" : value.toLocaleString());
const when = (value: string) => new Date(value).toLocaleString();

export default function TracesPage() {
  const [traces, setTraces] = useState<Trace[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [auto, setAuto] = useState(true);

  const load = useCallback(async () => {
    try {
      const body = await getJson<{ traces: Trace[] }>("/api/traces?limit=200");
      setTraces(body.traces);
      setError(null);
      setSelectedId((current) => current ?? body.traces[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!auto) return;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [auto, load]);

  const selected = traces.find((trace) => trace.id === selectedId) ?? null;
  const totals = useMemo(
    () =>
      traces.reduce(
        (acc, trace) => ({
          calls: acc.calls + 1,
          errors: acc.errors + (trace.ok ? 0 : 1),
          prompt: acc.prompt + (trace.promptTokens ?? 0),
          completion: acc.completion + (trace.completionTokens ?? 0),
          total: acc.total + (trace.totalTokens ?? 0),
        }),
        { calls: 0, errors: 0, prompt: 0, completion: 0, total: 0 },
      ),
    [traces],
  );

  const clear = async () => {
    await sendJson("/api/traces", "DELETE");
    setSelectedId(null);
    await load();
  };

  return (
    <div>
      <h1>AI API traces</h1>
      <p className="muted">
        Every outbound model call recorded by the server: request headers, request body, response and token
        consumption. Authorization headers are stored as <code>[redacted]</code>; keys never leave the server.
        Headers are the server-side request envelope; a provider SDK may add transport headers on the wire.
      </p>
      <div className="toolbar">
        <button onClick={load}>Refresh</button>
        <label className="row small" style={{ margin: 0, flex: "none" }}>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} style={{ width: "auto" }} />
          auto-refresh
        </label>
        <button className="danger" onClick={clear} disabled={traces.length === 0}>
          Clear traces
        </button>
        <span className="right muted small">{loading ? "loading…" : `${traces.length} calls`}</span>
      </div>
      {error && <div className="notice bad">{error} — is the API running on port 8787?</div>}
      <div className="stat-grid">
        <div className="stat"><b>{totals.calls}</b><span>calls</span></div>
        <div className="stat"><b className={totals.errors ? "bad" : "ok"}>{totals.errors}</b><span>errors</span></div>
        <div className="stat"><b>{tokens(totals.prompt)}</b><span>prompt tokens</span></div>
        <div className="stat"><b>{tokens(totals.completion)}</b><span>completion tokens</span></div>
        <div className="stat"><b>{tokens(totals.total)}</b><span>total tokens</span></div>
      </div>
      {traces.length === 0 && !loading ? (
        <div className="notice">
          No AI calls yet. Open the <a href="/office-view" target="_blank" rel="noreferrer">3D office</a> → AI
          Providers → <b>Test</b>, or call <code>POST /api/config/test</code>. Each probe appears here.
        </div>
      ) : (
        <div className="split wide-left">
          <div className="tablewrap scroll">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Agent</th>
                  <th>Provider / model</th>
                  <th>Status</th>
                  <th>Latency</th>
                  <th>Tokens</th>
                </tr>
              </thead>
              <tbody>
                {traces.map((trace) => (
                  <tr
                    key={trace.id}
                    className={selectedId === trace.id ? "clickable selected" : "clickable"}
                    onClick={() => setSelectedId(trace.id)}
                  >
                    <td className="mono small">{when(trace.at)}</td>
                    <td>{trace.agentId ?? <span className="muted">ad-hoc</span>}</td>
                    <td>
                      <div>{trace.provider}</div>
                      <div className="muted small mono">{trace.model}</div>
                    </td>
                    <td>
                      <span className={`pill ${trace.ok ? "ok" : "bad"}`}>
                        {trace.ok ? "ok" : "error"}
                        {trace.status ? ` · ${trace.status}` : ""}
                      </span>
                    </td>
                    <td className="mono">{trace.latencyMs} ms</td>
                    <td className="mono small">
                      {tokens(trace.promptTokens)} / {tokens(trace.completionTokens)} / {tokens(trace.totalTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="pane">
            {selected ? (
              <div className="card">
                <div className="row">
                  <h2 style={{ margin: 0 }}>
                    #{selected.id} · {selected.provider}/{selected.model}
                  </h2>
                  <span className={`pill ${selected.ok ? "ok" : "bad"}`}>{selected.ok ? "ok" : "error"}</span>
                </div>
                <p className="muted small">
                  {when(selected.at)} · {selected.kind} · {selected.latencyMs} ms
                  {selected.agentId ? ` · agent ${selected.agentId}` : ""}
                  {selected.baseUrl ? ` · ${selected.baseUrl}` : ""}
                </p>
                {selected.error && <div className="notice bad">{selected.error}</div>}
                <h3>Request headers</h3>
                <pre>{JSON.stringify(selected.requestHeaders, null, 2)}</pre>
                <h3>Request body</h3>
                <pre>{JSON.stringify(selected.requestBody, null, 2)}</pre>
                <h3>Response</h3>
                <pre>{JSON.stringify(selected.responseBody, null, 2)}</pre>
              </div> 
            ) : (
              <div className="notice">Select a call to inspect its request and response.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}