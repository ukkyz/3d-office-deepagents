// The delivery workflow the simulated office runs, plus the integration roadmap
// from docs/deepagents-integration-plan.md. The Workflow page renders both.
export const DELIVERY_WORKFLOW = {
  phases: [
    { id: "intake", label: "Intake", detail: "Service Desk intake · charter & triage" },
    { id: "requirements", label: "Requirements", detail: "Discovery · prioritisation", gate: "G1" },
    { id: "design", label: "Design", detail: "Architecture · decisions", gate: "G2" },
    {
      id: "iteration",
      label: "Iteration × N",
      steps: ["Test (RED)", "Build (GREEN)", "Verify", "Security"],
      gate: "G3.n",
    },
    { id: "release", label: "Release", detail: "Planning · staging · rollout", gate: "G4" },
    { id: "operate", label: "Operate", detail: "Monitoring · retrospective" },
  ],
  gates: [
    { id: "G1", name: "Requirements Review", criteria: ["Given/When/Then criteria", "one test per criterion", "scope frozen"] },
    { id: "G2", name: "Design Review", criteria: ["NFRs covered", "threat model", "backward-compatible data"] },
    { id: "G3.n", name: "Iteration Exit", criteria: ["tests green", "no Sev-1/2 defects", "security clean"] },
    { id: "G4", name: "Go / No-Go", criteria: ["staging regression green", "rollback rehearsed", "sign-off"] },
  ],
};

export const INTEGRATION_ROADMAP = [
  { id: "p0", label: "Phase 0 · Groundwork", detail: "server, TypeScript, config" },
  { id: "p1", label: "Phase 1 · Providers", detail: "bindings, probes, AI Providers tab" },
  { id: "p2", label: "Phase 2 · Agent graph", detail: "org → deepagents hierarchy" },
  { id: "p3", label: "Phase 3 · Director + SSE", detail: "live events into the office" },
  { id: "p4", label: "Phase 4 · Gates", detail: "human-in-the-loop approvals" },
  { id: "p5", label: "Phase 5 · Artifacts", detail: "playbook and bundle from real files" },
  { id: "p6", label: "Phase 6 · Real tests", detail: "sandboxed Playwright execution" },
  { id: "p7", label: "Phase 7 · Hardening", detail: "auth, budgets, deployment" },
];