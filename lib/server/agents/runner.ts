import type { AgentConfig } from "../config/store";
import type { Env } from "../llm/registry";
import { redactSecrets } from "../redact";
import { createOfficeAgentGraph, inspectAgentGraph, type ModelResolver } from "./graph";
import { RunManager } from "./runs";
import type { PhaseOutput, RunMetadata } from "./schemas";

export type RunRequest = {
  title: string;
  requestType?: "new-app" | "enhancement" | "bugfix";
  iterations?: number;
  runId?: string;
  dryRun?: boolean;
  runsRoot?: string;
  config?: AgentConfig;
  env?: Env;
  modelResolver?: ModelResolver;
};

export type RunResult = {
  run: RunMetadata;
  dir: string;
  structuredResponse?: PhaseOutput;
};

export async function executeAgentRun(req: RunRequest): Promise<RunResult> {
  const title = req.title.trim();
  if (!title) {
    throw new Error("Request title must not be empty");
  }

  const manager = new RunManager(req.runsRoot);
  const { run, dir } = manager.createRun({
    runId: req.runId,
    title,
    requestType: req.requestType ?? "new-app",
    iterations: req.iterations ?? 1,
    status: req.dryRun ? "dry-run" : "running",
  });

  if (req.dryRun) {
    const nodes = await inspectAgentGraph({ config: req.config, env: req.env });
    manager.appendTrace(run.runId, {
      event: "dry_run",
      agentCount: nodes.length,
      configuredCount: nodes.filter((n) => n.binding?.configured).length,
    });
    const updated = manager.updateRun(run.runId, {
      status: "dry-run",
      agentsInvolved: nodes.map((n) => n.id),
      summary: `Dry run inspected ${nodes.length} agents.`,
    });
    return { run: updated, dir };
  }

  const artifactsWritten = new Set<string>();
  let secrets: string[] = [];

  try {
    const graph = await createOfficeAgentGraph({
      runDir: dir,
      config: req.config,
      env: req.env,
      modelResolver: req.modelResolver,
      onArtifactWritten: (relPath) => {
        artifactsWritten.add(relPath);
        manager.appendTrace(run.runId, { event: "artifact_written", path: relPath }, secrets);
      },
    });
    secrets = graph.secrets;

    manager.appendTrace(
      run.runId,
      { event: "run_started", title, requestType: run.requestType, iterations: run.iterations },
      secrets,
    );

    const prompt = [
      `Execute SDLC delivery for request: "${title}"`,
      `Run ID: ${run.runId}`,
      `Request type: ${run.requestType}`,
      `Iterations: ${run.iterations}`,
      "Coordinate with your Tier 1 leads and Tier 2 specialists, write validated artifacts with write_run_artifact, and return the final PhaseOutput.",
    ].join("\n");

    const result = await graph.aria.invoke({
      messages: [{ role: "user", content: prompt }],
    });

    const structuredResponse = (result as { structuredResponse?: PhaseOutput }).structuredResponse;
    manager.appendTrace(
      run.runId,
      {
        event: "run_completed",
        gatePassed: structuredResponse?.gatePassed ?? true,
        artifactCount: artifactsWritten.size,
      },
      secrets,
    );

    const updated = manager.updateRun(run.runId, {
      status: "completed",
      agentsInvolved: [graph.rootAgent.id],
      artifacts: [...artifactsWritten],
      summary: structuredResponse?.summary ?? "Run completed.",
    });

    return { run: updated, dir, structuredResponse };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecrets(rawMsg, secrets);
    manager.appendTrace(run.runId, { event: "run_failed", error: safeMsg }, secrets);
    const updated = manager.updateRun(run.runId, {
      status: "failed",
      artifacts: [...artifactsWritten],
      error: safeMsg,
    });
    throw Object.assign(new Error(safeMsg), { run: updated, dir });
  }
}
