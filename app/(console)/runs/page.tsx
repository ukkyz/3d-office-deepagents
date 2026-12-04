"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getJson, sendJson } from "../../../lib/api";

/* Shapes returned by /api/runs*. Kept local so the page is self-contained. */

type GateStatus = "pending" | "awaiting_approval" | "approved" | "rejected";

type Gate = {
  id: string;
  name: string;
  phaseId: string;
  attempt: number;
  status: GateStatus;
  criteria: string[];
  requires: string[];
  openedAt: string | null;
  decidedAt: string | null;
  decision: { decision: "approve" | "reject"; reviewer: string; note: string; at: string } | null;
  history: { decision: string; reviewer: string; note: string; at: string }[];
};

type Phase = {
  id: string;
  label: string;
  gateId: string | null;
  status: string;
  summary?: string;
  artifacts: string[];
};

type RunBudget = {
  maxModelCalls: number;
  maxToolCalls: number;
  maxWallClockMs: number;
  maxTokens: number;
  maxCostUsd: number;
};

type RunUsage = {
  modelCalls: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  tokens: number;
  estimatedCostUsd: number;
  elapsedMs: number;
};

type Run = {
  runId: string;
  title: string;
  status: string;
  requestType: string;
  iterations: number;
  createdAt: string;
  updatedAt: string;
  summary?: string;
  error?: string;
  autoApprove: boolean;
  gates: Gate[];
  phases: Phase[];
  currentGateId: string | null;
  artifacts: string[];
  checkpoints: { at: string; step: number; phaseId: string; status: string; gateId: string | null }[];
  budget?: RunBudget;
  usage?: RunUsage;
  cancelledAt?: string;
  cancelledBy?: string;
};

type RunListEntry = {
  runId: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  summary?: string;
  error?: string;
  gates: { id: string; name: string; status: GateStatus; attempt: number; reviewer: string | null }[];
  awaitingGateId: string | null;
  artifactCount: number;
  complete: boolean;
};

type ArtifactEntry = {
  path: string;
  file: string;
  kind: string | null;
  valid: boolean;
  bytes: number;
  error?: string;
  content: unknown;
};

type TestCaseRow = {
  id?: string;
  testId?: string;
  title?: string;
  criterionId: string;
  phase: "RED" | "GREEN";
  status?: "passed" | "failed" | "skipped" | "timedOut";
  passed?: boolean;
  durationMs: number;
  message?: string;
  source?: string;
};

type TestResultsArtifactContent = {
  iteration?: number;
  phase?: "RED" | "GREEN";
  executed?: boolean;
  runnerKind?: string;
  provenance?: string;
  tddVerified?: boolean;
  tddReason?: string;
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  cases?: TestCaseRow[];
};

type TestRunRecord = {
  testRunId: string;
  runId: string;
  kind: "local" | "docker";
  status: "running" | "passed" | "failed" | "timed_out" | "unavailable" | "cancelled" | "error";
  executed: boolean;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  error?: string;
  cases: TestCaseRow[];
  startedAt: string;
  finishedAt?: string | null;
};

type ArtifactsView = {
  runId: string;
  complete: boolean;
  missing: string[];
  kinds: { kind: string; present: boolean; files: string[] }[];
  artifacts: ArtifactEntry[];
  playbook: { markdown: string; feature: string; spec: string; config: string; manifestJson: string; warnings: string[] };
};

type TraceLine = { ts?: string; event?: string; [key: string]: unknown };

type GateDiagnostics = {
  blockers: string[];
  warnings: string[];
};

const TABS = [
  { id: "playbook", label: "PLAYBOOK.md" },
  { id: "feature", label: "Gherkin" },
  { id: "spec", label: "Playwright spec" },
  { id: "manifest", label: "Manifest" },
  { id: "tests", label: "Tests" },
] as const;

type TabId = (typeof TABS)[number]["id"];

function pillClass(status: string): string {
  if (status === "approved" || status === "completed" || status === "passed") return "pill ok";
  if (status === "rejected" || status === "failed" || status === "timedOut" || status === "timed_out") return "pill bad";
  if (status === "awaiting_approval" || status === "running" || status === "unavailable") return "pill warn";
  return "pill";
}

function statusClass(status: string): string {
  if (status === "approved") return "ok";
  if (status === "rejected") return "bad";
  if (status === "awaiting_approval") return "warn";
  return "muted";
}

const formatWhen = (value?: string | null) => (value ? new Date(value).toLocaleString() : "—");

export default function RunsPage() {
  const [entries, setEntries] = useState<RunListEntry[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    run: Run;
    trace: TraceLine[];
    awaitingGateId: string | null;
    gateDiagnostics: GateDiagnostics;
    testRuns: TestRunRecord[];
  } | null>(null);
  const [artifacts, setArtifacts] = useState<ArtifactsView | null>(null);
  const [tab, setTab] = useState<TabId>("playbook");
  const [selectedArtifact, setSelectedArtifact] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [reviewer, setReviewer] = useState("operator");
  const [testGrep, setTestGrep] = useState("");
  const [busy, setBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);

  useEffect(() => {
    getJson<{ authenticated: boolean; session: { user: string } | null }>("/api/auth/session")
      .then((s) => {
        if (s.session?.user) setReviewer(s.session.user);
      })
      .catch(() => {});
  }, []);

  const loadList = useCallback(async () => {
    try {
      const body = await getJson<{ runs: RunListEntry[]; counts: Record<string, number> }>("/api/runs?limit=200");
      setEntries(body.runs);
      setCounts(body.counts);
      setSelectedId((current) => current ?? body.runs[0]?.runId ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadDetail = useCallback(async (runId: string) => {
    try {
      const [detailBody, artifactBody] = await Promise.all([
        getJson<{
          run: Run;
          trace: TraceLine[];
          awaitingGateId: string | null;
          gateDiagnostics?: GateDiagnostics;
          testRuns?: TestRunRecord[];
        }>(`/api/runs/${runId}`),
        getJson<ArtifactsView>(`/api/runs/${runId}/artifacts`),
      ]);
      setDetail({
        run: detailBody.run,
        trace: detailBody.trace,
        awaitingGateId: detailBody.awaitingGateId,
        gateDiagnostics: detailBody.gateDiagnostics ?? { blockers: [], warnings: [] },
        testRuns: detailBody.testRuns ?? [],
      });
      setArtifacts(artifactBody);
      setSelectedArtifact((current) =>
        current && artifactBody.artifacts.some((a) => a.path === current) ? current : artifactBody.artifacts[0]?.path ?? null,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setArtifacts(null);
      return;
    }
    loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      loadList();
      if (selectedId) loadDetail(selectedId);
    }, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, loadList, loadDetail, selectedId]);

  const pendingGate = useMemo(() => detail?.run.gates.find((gate) => gate.status === "awaiting_approval") ?? null, [detail]);

  const decide = async (decision: "approve" | "reject") => {
    if (!selectedId || !pendingGate) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/runs/${selectedId}/gate`, "POST", {
        gateId: pendingGate.id,
        decision,
        note,
        reviewer: reviewer.trim() || "operator",
      });
      setNote("");
      await Promise.all([loadList(), loadDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelCurrentRun = async () => {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/api/runs/${selectedId}/cancel`, "POST", { reason: "Cancelled from console UI" });
      await Promise.all([loadList(), loadDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const triggerTestRun = async () => {
    if (!selectedId) return;
    setTestBusy(true);
    setError(null);
    try {
      await sendJson(`/api/runs/${selectedId}/tests`, "POST", {
        ...(testGrep.trim() ? { grep: testGrep.trim() } : {}),
      });
      await loadDetail(selectedId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTestBusy(false);
    }
  };

  const content = useMemo(() => {
    if (!artifacts) return "";
    if (tab === "playbook") return artifacts.playbook.markdown;
    if (tab === "feature") return artifacts.playbook.feature;
    if (tab === "spec") return artifacts.playbook.spec;
    if (tab === "manifest") return artifacts.playbook.manifestJson;
    return "";
  }, [artifacts, tab]);

  const artifactJson = useMemo(() => {
    const match = artifacts?.artifacts.find((a) => a.path === selectedArtifact);
    if (!match) return "";
    return typeof match.content === "string" ? match.content : JSON.stringify(match.content, null, 2);
  }, [artifacts, selectedArtifact]);

  const testSummary = useMemo(() => {
    const resultArtifacts = (artifacts?.artifacts ?? [])
      .filter((a) => a.kind === "test-results" && a.content && typeof a.content === "object")
      .map((a) => ({ path: a.file, data: a.content as TestResultsArtifactContent }));

    const artifactCases: TestCaseRow[] = [];
    for (const entry of resultArtifacts) {
      for (const c of entry.data.cases ?? []) {
        artifactCases.push({ ...c, source: entry.path });
      }
    }

    const liveRuns = detail?.testRuns ?? [];
    const liveCases: TestCaseRow[] = [];
    for (const tr of liveRuns) {
      for (const c of tr.cases ?? []) {
        liveCases.push({ ...c, source: tr.testRunId });
      }
    }

    const latestArtifact = resultArtifacts[resultArtifacts.length - 1]?.data ?? null;
    const latestLive = liveRuns[0] ?? null;
    const runningLive = liveRuns.find((tr) => tr.status === "running") ?? null;
    const unavailable =
      latestArtifact?.provenance === "execution unavailable" ||
      latestLive?.status === "unavailable" ||
      latestLive?.executed === false;

    return {
      resultArtifacts,
      cases: artifactCases.length > 0 ? artifactCases : liveCases,
      latestArtifact,
      latestLive,
      runningLive,
      unavailable,
    };
  }, [artifacts, detail]);

  const gateBlocked = (detail?.gateDiagnostics.blockers.length ?? 0) > 0;
  const canCancel = detail?.run.status === "running" || detail?.run.status === "awaiting_approval";

  return (
    <div>
      <div className="toolbar">
        <div>
          <h1>Delivery runs &amp; gates</h1>
          <p className="muted" style={{ margin: 0 }}>
            Real agent runs. Approve or reject each gate, inspect the persisted artifacts, and download the
            playbook + Playwright bundle.
          </p>
        </div>
        <span className="right" />
        <label className="small muted" style={{ display: "inline-flex", gap: 6, alignItems: "center", margin: 0 }}>
          <input
            type="checkbox"
            checked={autoRefresh}
            onChange={(event) => setAutoRefresh(event.target.checked)}
            style={{ width: "auto" }}
            data-testid="runs-auto-refresh"
          />
          auto-refresh
        </label>
        <button onClick={() => selectedId && loadDetail(selectedId)} data-testid="runs-refresh">
          Refresh
        </button>
      </div>

      {error && (
        <div className="notice bad" data-testid="runs-error">
          {error}
        </div>
      )}

      <div className="stat-grid" data-testid="runs-counts">
        <div className="stat">
          <b>{entries.length}</b>
          <span>runs</span>
        </div>
        <div className="stat">
          <b className="warn">{counts.awaiting_approval ?? 0}</b>
          <span>awaiting approval</span>
        </div>
        <div className="stat">
          <b className="ok">{counts.completed ?? 0}</b>
          <span>completed</span>
        </div>
        <div className="stat">
          <b className="bad">{counts.failed ?? 0}</b>
          <span>failed</span>
        </div>
        <div className="stat">
          <b>{counts.rejected ?? 0}</b>
          <span>rejected</span>
        </div>
      </div>

      <div className="split wide-left">
        <div className="pane card" style={{ padding: 0 }}>
          <div className="tablewrap" style={{ border: 0, borderRadius: 0 }}>
            <table data-testid="runs-table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Gates</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr
                    key={entry.runId}
                    className={entry.runId === selectedId ? "clickable selected" : "clickable"}
                    onClick={() => setSelectedId(entry.runId)}
                    data-testid={`run-row-${entry.runId}`}
                  >
                    <td>
                      <div>{entry.title}</div>
                      <div className="small muted mono">{entry.runId}</div>
                    </td>
                    <td>
                      <span className={pillClass(entry.status)}>{entry.status}</span>
                      {entry.awaitingGateId && <div className="small warn">{entry.awaitingGateId}</div>}
                    </td>
                    <td className="small mono">
                      {entry.gates.map((gate) => (
                        <span key={gate.id} className={statusClass(gate.status)}>
                          {gate.id}
                          {gate.status === "approved" ? "✓" : gate.status === "rejected" ? "✕" : gate.status === "awaiting_approval" ? "…" : "·"}{" "}
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
                {!entries.length && (
                  <tr>
                    <td colSpan={3} className="muted">
                      No runs yet. Start one with{" "}
                      <code className="mono">POST /api/runs</code> or{" "}
                      <code className="mono">npm run agent -- &quot;&lt;request&gt;&quot;</code>.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="pane">
          {!detail && <div className="notice">Select a run to inspect its gates and artifacts.</div>}
          {detail && (
            <>
              <div className="card">
                <div className="toolbar" style={{ marginBottom: 6 }}>
                  <div>
                    <h2 style={{ margin: 0 }}>
                      {detail.run.title}{" "}
                      <span className={pillClass(detail.run.status)} data-testid="run-status">
                        {detail.run.status}
                      </span>
                    </h2>
                    <div className="small muted mono">
                      {detail.run.runId} · {detail.run.requestType} · {detail.run.iterations} iteration(s) ·{" "}
                      {detail.run.autoApprove ? "auto-approve" : "human-in-the-loop"}
                    </div>
                  </div>
                  <span className="right" />
                  {canCancel && (
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={cancelCurrentRun}
                      data-testid="cancel-run-button"
                    >
                      Cancel run
                    </button>
                  )}
                  <a className="badge" href={`/api/runs/${detail.run.runId}/bundle`} data-testid="bundle-download">
                    download bundle .zip
                  </a>
                </div>
                {detail.run.summary && <p className="muted">{detail.run.summary}</p>}
                {detail.run.error && <div className="notice bad">{detail.run.error}</div>}
                {detail.run.usage && detail.run.budget && (
                  <div className="small muted mono" style={{ marginTop: 8 }} data-testid="run-budget-usage">
                    Budget: models {detail.run.usage.modelCalls}/{detail.run.budget.maxModelCalls} · tools{" "}
                    {detail.run.usage.toolCalls}/{detail.run.budget.maxToolCalls} · tokens{" "}
                    {detail.run.usage.tokens}/{detail.run.budget.maxTokens} · est. $
                    {detail.run.usage.estimatedCostUsd.toFixed(4)}/${detail.run.budget.maxCostUsd}
                  </div>
                )}
              </div>

              {pendingGate && (
                <div className="card" style={{ marginTop: 14, borderColor: "#6b4a1f" }} data-testid="gate-card">
                  <h2>
                    Gate {pendingGate.id} · {pendingGate.name} <span className="pill warn">awaiting approval</span>
                  </h2>
                  <p className="muted small">
                    Phase <span className="mono">{pendingGate.phaseId}</span> · review {pendingGate.attempt} · opened{" "}
                    {formatWhen(pendingGate.openedAt)}
                  </p>
                  {detail.gateDiagnostics.blockers.length > 0 && (
                    <div className="notice bad" data-testid="gate-security-blockers">
                      <strong>Approval blocked:</strong> {detail.gateDiagnostics.blockers.join(" ")}
                    </div>
                  )}
                  {detail.gateDiagnostics.warnings.length > 0 && (
                    <div className="notice warn" data-testid="gate-test-warnings">
                      {detail.gateDiagnostics.warnings.join(" ")}
                    </div>
                  )}
                  <div className="two-col">
                    <div>
                      <h3>Criteria</h3>
                      <ul className="muted small">
                        {pendingGate.criteria.map((criterion) => (
                          <li key={criterion}>{criterion}</li>
                        ))}
                      </ul>
                      <h3>Required artifacts</h3>
                      <ul className="small">
                        {pendingGate.requires.map((kind) => {
                          const present = artifacts?.kinds.find((k) => k.kind === kind)?.present;
                          return (
                            <li key={kind} className={present ? "ok" : "warn"}>
                              {present ? "✓" : "!"} {kind}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                    <div>
                      <label htmlFor="gate-reviewer">Reviewer (signed-in identity)</label>
                      <input
                        id="gate-reviewer"
                        value={reviewer}
                        onChange={(event) => setReviewer(event.target.value)}
                        data-testid="gate-reviewer"
                      />
                      <label htmlFor="gate-note">Decision note</label>
                      <textarea
                        id="gate-note"
                        value={note}
                        placeholder="Why is this approved or rejected?"
                        onChange={(event) => setNote(event.target.value)}
                        data-testid="gate-note"
                      />
                      <div className="row gap" style={{ marginTop: 10 }}>
                        <button
                          className="primary"
                          disabled={busy || gateBlocked}
                          onClick={() => decide("approve")}
                          data-testid="gate-approve"
                        >
                          Approve &amp; resume
                        </button>
                        <button className="danger" disabled={busy} onClick={() => decide("reject")} data-testid="gate-reject">
                          Reject
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <h3 style={{ marginTop: 18 }}>Gate register</h3>
              <div className="tablewrap">
                <table data-testid="gate-register">
                  <thead>
                    <tr>
                      <th>Gate</th>
                      <th>Phase</th>
                      <th>Review</th>
                      <th>Status</th>
                      <th>Reviewer</th>
                      <th>Decided</th>
                      <th>Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.run.gates.map((gate) => (
                      <tr key={gate.id} data-testid={`gate-row-${gate.id}`}>
                        <td>
                          <div className="mono">{gate.id}</div>
                          <div className="small muted">{gate.name}</div>
                        </td>
                        <td className="mono small">{gate.phaseId}</td>
                        <td className="mono">{gate.attempt}</td>
                        <td>
                          <span className={pillClass(gate.status)}>{gate.status}</span>
                        </td>
                        <td className="small">{gate.decision?.reviewer ?? "—"}</td>
                        <td className="small">{formatWhen(gate.decidedAt)}</td>
                        <td className="small muted">{gate.decision?.note ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <h3>Phase log</h3>
              <div className="tablewrap">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Phase</th>
                      <th>Status</th>
                      <th>Gate</th>
                      <th>Summary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.run.phases.map((phase, index) => (
                      <tr key={phase.id}>
                        <td className="mono">{index + 1}</td>
                        <td>
                          <div>{phase.label}</div>
                          <div className="small muted mono">{phase.id}</div>
                        </td>
                        <td>
                          <span className={pillClass(phase.status)}>{phase.status}</span>
                        </td>
                        <td className="mono small">{phase.gateId ?? "—"}</td>
                        <td className="small muted">{phase.summary ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>

      {detail && artifacts && (
        <>
          <h2 style={{ marginTop: 24 }}>Artifacts</h2>
          <p className="muted small">
            {artifacts.complete ? (
              <span className="ok">All core artifacts present.</span>
            ) : (
              <span className="warn">Missing: {artifacts.missing.join(", ")}</span>
            )}{" "}
            · generated from <code className="mono">runs/{detail.run.runId}/artifacts/</code>
            {artifacts.playbook.warnings.length > 0 && <span className="warn"> · {artifacts.playbook.warnings.join(" · ")}</span>}
          </p>

          <div className="split">
            <div className="pane card" style={{ padding: 0 }}>
              <div className="tablewrap" style={{ border: 0, borderRadius: 0 }}>
                <table data-testid="artifact-list">
                  <thead>
                    <tr>
                      <th>Artifact</th>
                      <th>Kind</th>
                      <th>Valid</th>
                      <th>Bytes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {artifacts.artifacts.map((entry) => (
                      <tr
                        key={entry.path}
                        className={entry.path === selectedArtifact ? "clickable selected" : "clickable"}
                        onClick={() => setSelectedArtifact(entry.path)}
                      >
                        <td className="mono small">{entry.file}</td>
                        <td className="small">{entry.kind ?? "—"}</td>
                        <td>
                          <span className={entry.valid ? "ok" : "bad"}>{entry.valid ? "valid" : "invalid"}</span>
                        </td>
                        <td className="mono small">{entry.bytes}</td>
                      </tr>
                    ))}
                    {!artifacts.artifacts.length && (
                      <tr>
                        <td colSpan={4} className="muted">
                          No artifacts were persisted for this run.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="pane">
              <pre style={{ maxHeight: 380, overflow: "auto" }} data-testid="artifact-json">
                {artifactJson || "// select an artifact"}
              </pre>
            </div>
          </div>

          <div className="toolbar" style={{ marginTop: 18 }}>
            {TABS.map((entry) => (
              <button
                key={entry.id}
                className={entry.id === tab ? "primary" : ""}
                onClick={() => setTab(entry.id)}
                data-testid={`artifact-tab-${entry.id}`}
              >
                {entry.label}
              </button>
            ))}
          </div>

          {tab === "tests" ? (
            <div className="card" data-testid="tests-panel">
              <div className="toolbar" style={{ marginBottom: 10 }}>
                <div>
                  <h3 style={{ margin: 0 }}>
                    Playwright Execution &amp; TDD Verification{" "}
                    <span
                      className={
                        testSummary.latestArtifact?.tddVerified
                          ? "pill ok"
                          : testSummary.unavailable
                            ? "pill warn"
                            : "pill"
                      }
                      data-testid="tdd-verified-badge"
                    >
                      {testSummary.latestArtifact?.tddVerified
                        ? "RED → GREEN verified"
                        : testSummary.unavailable
                          ? "execution unavailable"
                          : "TDD unverified"}
                    </span>
                  </h3>
                  <div className="small muted">
                    {testSummary.latestArtifact?.provenance ??
                      (testSummary.latestLive
                        ? `Live test run (${testSummary.latestLive.kind}): ${testSummary.latestLive.status}`
                        : "No test execution recorded yet.")}
                    {testSummary.latestArtifact?.tddReason ? ` · ${testSummary.latestArtifact.tddReason}` : ""}
                  </div>
                </div>
                <span className="right" />
                <input
                  value={testGrep}
                  onChange={(e) => setTestGrep(e.target.value)}
                  placeholder="grep e.g. @G3.1"
                  style={{ width: 180 }}
                  data-testid="tests-grep-input"
                />
                <button
                  type="button"
                  className="primary"
                  disabled={testBusy || Boolean(testSummary.runningLive)}
                  onClick={triggerTestRun}
                  data-testid="run-tests-button"
                >
                  {testSummary.runningLive ? "Running…" : "Run tests"}
                </button>
              </div>

              {testSummary.runningLive && (
                <div className="notice warn" data-testid="tests-live-status">
                  Test run <code className="mono">{testSummary.runningLive.testRunId}</code> is running (
                  {testSummary.runningLive.kind})…
                </div>
              )}

              {testSummary.unavailable && (
                <div className="notice warn" data-testid="tests-unavailable">
                  Execution unavailable: {testSummary.latestLive?.error || testSummary.latestArtifact?.tddReason || "Real test runner disabled or unavailable."}
                </div>
              )}

              <div className="tablewrap">
                <table data-testid="tests-table">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Criterion</th>
                      <th>Phase</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {testSummary.cases.map((c, idx) => {
                      const id = c.id ?? c.testId ?? `case-${idx + 1}`;
                      const statusLabel = c.status ?? (c.passed ? "passed" : "failed");
                      return (
                        <tr key={`${id}-${c.phase}-${idx}`}>
                          <td className="mono small">{id}</td>
                          <td className="mono small">{c.criterionId}</td>
                          <td>
                            <span className={c.phase === "RED" ? "pill warn" : "pill ok"}>{c.phase}</span>
                          </td>
                          <td>
                            <span className={pillClass(statusLabel)}>{statusLabel}</span>
                          </td>
                          <td className="mono small">{c.durationMs}ms</td>
                          <td className="small muted">{c.message ?? "—"}</td>
                        </tr>
                      );
                    })}
                    {testSummary.cases.length === 0 && (
                      <tr>
                        <td colSpan={6} className="muted">
                          No executed test cases recorded. Enable <code className="mono">DEEPAGENTS_TEST_EXECUTION=local</code>{" "}
                          or <code className="mono">docker</code> and click Run tests.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <pre style={{ maxHeight: 560, overflow: "auto" }} data-testid="artifact-preview">
              {content}
            </pre>
          )}
        </>
      )}

      {detail && (
        <>
          <h2 style={{ marginTop: 24 }}>Run trace</h2>
          <p className="muted small">
            Persisted to <code className="mono">runs/{detail.run.runId}/trace.jsonl</code> with key material redacted.
          </p>
          <div className="tablewrap">
            <table data-testid="run-trace">
              <thead>
                <tr>
                  <th>At</th>
                  <th>Event</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {[...detail.trace].reverse().slice(0, 60).map((line, index) => {
                  const { ts, event, ...rest } = line;
                  return (
                    <tr key={`${ts}-${index}`}>
                      <td className="mono small">{formatWhen(ts)}</td>
                      <td className="mono small">{String(event ?? "?")}</td>
                      <td className="small muted mono">
                        {Object.entries(rest)
                          .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
                          .join("  ")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
