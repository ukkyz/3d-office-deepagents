"use client";

import { useEffect, useMemo, useState } from "react";
import Mermaid from "../../../components/Mermaid";
import { getJson } from "../../../lib/api";
import { deliveryDiagram, roadmapDiagram, type Workflow } from "../../../lib/diagrams";

export default function WorkflowPage() {
  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<Workflow>("/api/workflow")
      .then((body) => setWorkflow(body))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const delivery = useMemo(() => (workflow ? deliveryDiagram(workflow) : ""), [workflow]);
  const roadmap = useMemo(() => (workflow ? roadmapDiagram(workflow) : ""), [workflow]);

  return (
    <div>
      <h1>Project workflow</h1>
      <p className="muted">
        The delivery lifecycle the office simulates, including the phase-gate reviews, and the integration roadmap
        from the DeepAgents plan.
      </p>
      {error && <div className="notice bad">{error}</div>}
      {workflow && (
        <>
          <h2>Delivery lifecycle</h2>
          <Mermaid id="delivery" code={delivery} />
          <div className="cards" style={{ marginTop: 12 }}>
            {workflow.delivery.phases.map((phase) => (
              <div className="card" key={phase.id}>
                <h2>{phase.label}</h2>
                {phase.detail && <p className="muted">{phase.detail}</p>}
                {phase.steps && (
                  <p className="small">
                    {phase.steps.map((step, index) => (
                      <span key={step}>
                        {index > 0 && " → "}
                        <span className="badge">{step}</span>
                      </span>
                    ))}
                  </p>
                )}
                {phase.gate && <p className="small muted">exit gate: {phase.gate}</p>}
              </div>
            ))}
          </div>
          <div className="cards" style={{ marginTop: 12 }}>
            {workflow.delivery.gates.map((gate) => (
              <div className="card" key={gate.id}>
                <h2>
                  {gate.id} · {gate.name}
                </h2>
                <ul className="muted small">
                  {gate.criteria.map((criterion) => (
                    <li key={criterion}>{criterion}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <h2 style={{ marginTop: 22 }}>Integration roadmap</h2>
          <Mermaid id="roadmap" code={roadmap} />
          <div className="tablewrap" style={{ marginTop: 12 }}>
            <table>
              <thead>
                <tr><th>#</th><th>Phase</th><th>Detail</th></tr>
              </thead>
              <tbody>
                {workflow.roadmap.map((step) => (
                  <tr key={step.id}>
                    <td className="mono">{step.id}</td>
                    <td>{step.label}</td>
                    <td className="muted">{step.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}