export type WorkflowPhase = {
  id: string;
  label: string;
  detail?: string;
  steps?: string[];
  gate?: string;
};

export type WorkflowGate = {
  id: string;
  name: string;
  criteria: string[];
};

export type Workflow = {
  delivery: {
    phases: WorkflowPhase[];
    gates: WorkflowGate[];
  };
  roadmap: { id: string; label: string; detail: string }[];
};

export type ContextEnvelope = {
  agent: {
    id: string;
    name: string;
    role: string;
    tier: number;
    tierLabel: string;
    boss: string | null;
    bossName: string | null;
    duty: string;
    reports: { id: string; name: string; role: string }[];
  };
  binding: {
    provider: string;
    model: string;
    baseUrl: string | null;
    apiKeyEnv: string;
    configured: boolean;
    keyHint: string | null;
    source: string;
  } | null;
  systemPrompt: string;
  tools: string[];
  request: { headers: Record<string, string>; body: Record<string, unknown> };
};

/** Mermaid-safe label: strip structural characters and cap length. */
export const mmd = (value: string, max = 90) =>
  String(value)
    .replace(/["\[\]{}()<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const gateId = (id: string) => `G_${mmd(id, 20).replace(/\W+/g, "_")}`;

export function contextDiagram(context: ContextEnvelope): string {
  const a = context.agent;
  const binding = context.binding
    ? `${context.binding.provider} / ${context.binding.model}`
    : "no binding resolved";
  const tools = context.tools.join(" · ");
  return `flowchart TD
  A["${mmd(`${a.name} · ${a.role} · tier ${a.tier}`)}"] --> B["Binding resolution"]
  B --> B1["agent override"]
  B --> B2["tier default"]
  B --> B3["global default"]
  B --> B4["DEEPAGENTS_MODEL"]
  B1 --> C["${mmd(binding)}"]
  B2 --> C
  B3 --> C
  B4 --> C
  C --> R["Provider request"]
  S["System prompt<br/>${mmd(`role · duty · boss: ${a.bossName ?? "none"} · ${a.reports.length} reports`)}"] --> R
  T["Tools<br/>${mmd(tools)}"] --> R
  U["Run input<br/>title + details"] --> R
  H["Headers<br/>content-type · auth redacted"] --> R
  R --> P["POST ${mmd(context.binding?.baseUrl ?? "provider endpoint")}"]
  P --> O["Response<br/>content + tool_calls"]
  O --> K["Token usage<br/>prompt / completion / total"]`;
}

export function deliveryDiagram(workflow: Workflow): string {
  const lines = ["flowchart LR"];
  const phases = workflow.delivery.phases;
  const gates = new Map(workflow.delivery.gates.map((gate) => [gate.id, gate]));
  const usedGates: string[] = [];

  phases.forEach((phase, index) => {
    const detail = phase.steps ? phase.steps.join(" → ") : phase.detail ?? "";
    lines.push(`  P${index}["${mmd(phase.label)}<br/>${mmd(detail)}"];`);
    const gate = phase.gate ? gates.get(phase.gate) : undefined;
    const gid = gate ? gateId(gate.id) : null;
    if (gate && gid) {
      lines.push(`  ${gid}{"${mmd(`${gate.id} · ${gate.name}`)}"}`);
      usedGates.push(gid);
      if (index < phases.length - 1) lines.push(`  P${index} --> ${gid} --> P${index + 1}`);
      else lines.push(`  P${index} --> ${gid}`);
    } else if (index < phases.length - 1) {
      lines.push(`  P${index} --> P${index + 1}`);
    }
  });

  lines.push("  classDef gate fill:#3a2a12,stroke:#ffb454,color:#ffdca8;");
  if (usedGates.length) lines.push(`  class ${usedGates.join(",")} gate;`);
  return lines.join("\n");
}

export function roadmapDiagram(workflow: Workflow): string {
  const lines = ["flowchart TD"];
  workflow.roadmap.forEach((step, index) => {
    lines.push(`  R${index}["${mmd(step.label)}"];`);
    if (index > 0) {
      const previous = workflow.roadmap[index - 1];
      lines.push(`  R${index - 1} -. "${mmd(previous.detail, 40)}" .-> R${index};`);
    }
  });
  const last = workflow.roadmap.at(-1);
  if (last) {
    lines.push(`  R${workflow.roadmap.length - 1} -. "${mmd(last.detail, 40)}" .-> Done(["Production"]);`);
  }
  lines.push("  classDef step fill:#10243a,stroke:#4cc9f0,color:#d7eef8;");
  lines.push(`  class ${workflow.roadmap.map((_, index) => `R${index}`).join(",")} step;`);
  return lines.join("\n");
}