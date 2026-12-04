"use client";

import { useEffect, useMemo, useState } from "react";
import Mermaid from "../../../components/Mermaid";
import { getJson } from "../../../lib/api";
import { contextDiagram, type ContextEnvelope } from "../../../lib/diagrams";

type AgentRow = { id: string; name: string; role: string; tier: number };

export default function ContextPage() {
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [agentId, setAgentId] = useState("aria");
  const [context, setContext] = useState<ContextEnvelope | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<{ agents: AgentRow[] }>("/api/agents")
      .then((body) => setAgents(body.agents))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    getJson<{ context: ContextEnvelope }>(`/api/context?agentId=${encodeURIComponent(agentId)}`)
      .then((body) => {
        setContext(body.context);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [agentId]);

  const code = useMemo(() => (context ? contextDiagram(context) : ""), [context]);

  return (
    <div>
      <h1>AI API context construction</h1>
      <p className="muted">
        How one agent becomes a provider request: binding resolution picks the provider and model, the org supplies
        the system prompt, tools and run input fill the body, and the key stays on the server. Pick an agent to see
        its actual envelope.
      </p>
      <div className="toolbar">
        <label style={{ margin: 0, flex: "none" }}>Agent</label>
        <select value={agentId} onChange={(e) => setAgentId(e.target.value)} style={{ maxWidth: 360 }}>
          {agents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} · {agent.role}
            </option>
          ))}
        </select>
        {context?.binding && (
          <span className="badge">
            {context.binding.source} → {context.binding.provider}/{context.binding.model}
          </span>
        )}
        {context?.binding && !context.binding.configured && (
          <span className="warn small">no API key configured</span>
        )}
      </div>
      {error && <div className="notice bad">{error}</div>}
      {context && (
        <>
          <Mermaid id={`context-${agentId}`} code={code} />
          <div className="two-col" style={{ marginTop: 14 }}>
            <div className="card">
              <h2>System prompt</h2>
              <pre>{context.systemPrompt}</pre>
              <h3>Resolved binding</h3>
              <pre>{JSON.stringify(context.binding, null, 2)}</pre>
              <h3>Tools</h3>
              <pre>{context.tools.join("\n")}</pre>
            </div>
            <div className="card">
              <h2>Request preview</h2>
              <h3>Headers</h3>
              <pre>{JSON.stringify(context.request.headers, null, 2)}</pre>
              <h3>Body</h3>
              <pre>{JSON.stringify(context.request.body, null, 2)}</pre>
            </div>
          </div>
        </>
      )}
    </div>
  );
}