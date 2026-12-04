import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  buildSystemPrompt,
  createOfficeAgentGraph,
  inspectAgentGraph,
} from "../lib/server/agents/graph";
import { executeAgentRun } from "../lib/server/agents/runner";
import { RunManager } from "../lib/server/agents/runs";
import { ArtifactSchema } from "../lib/server/agents/schemas";
import { createRunArtifactTools, resolveRunPath } from "../lib/server/agents/tools";
import { AGENTS } from "../lib/server/org";

class MockChatModel extends BaseChatModel {
  _llmType() {
    return "mock";
  }

  bindTools() {
    return this;
  }

  withStructuredOutput() {
    return this;
  }

  async _generate() {
    return {
      generations: [
        {
          text: "Completed.",
          message: new AIMessage({
            content: JSON.stringify({
              kind: "phase-output",
              runId: "mock-run",
              phase: "delivery",
              gatePassed: true,
              summary: "Mock delivery completed.",
              artifactPaths: [],
              nextPhase: null,
            }),
          }),
        },
      ],
    };
  }
}

test.describe("Phase 2: real agent graph & offline runtime", () => {
  test("builds the 20-agent hierarchy from org.js without duplicating the roster", async () => {
    const nodes = await inspectAgentGraph({
      config: { default: { provider: "openai", model: "gpt-4o-mini" } },
      env: { OPENAI_API_KEY: "sk-test-123456" },
    });

    expect(nodes).toHaveLength(AGENTS.length);
    expect(nodes).toHaveLength(20);

    const aria = nodes.find((n) => n.id === "aria");
    expect(aria).toBeTruthy();
    expect(aria.tier).toBe(0);
    expect(aria.boss).toBeNull();
    expect(aria.directReports.length).toBeGreaterThan(0);

    const prompt = buildSystemPrompt(AGENTS[0]);
    expect(prompt).toContain("Aria");
    expect(prompt).toContain("write_run_artifact");
  });

  test("resolves per-agent bindings: agent override -> tier default -> global default -> DEEPAGENTS_MODEL", async () => {
    const nodes = await inspectAgentGraph({
      config: {
        default: { provider: "openai", model: "gpt-4o-mini" },
        tiers: { "1": { provider: "openai", model: "gpt-4o" } },
        agents: { aria: { provider: "anthropic", model: "claude-sonnet-4-6" } },
      },
      env: {
        OPENAI_API_KEY: "sk-openai-1234",
        ANTHROPIC_API_KEY: "sk-ant-5678",
        DEEPAGENTS_MODEL: "openai:gpt-3.5-turbo",
      },
    });

    const aria = nodes.find((n) => n.id === "aria");
    const pandu = nodes.find((n) => n.id === "pandu");
    const tier2Agent = nodes.find((n) => n.tier === 2);

    expect(aria.binding.model).toBe("claude-sonnet-4-6");
    expect(aria.binding.source).toBe("agent");

    expect(pandu.binding.model).toBe("gpt-4o");
    expect(pandu.binding.source).toBe("tier");

    expect(tier2Agent.binding.model).toBe("gpt-4o-mini");
    expect(tier2Agent.binding.source).toBe("default");
  });

  test("constrains artifact tools to the active run workspace and validates schemas", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "office-run-"));
    try {
      expect(() => resolveRunPath(tmpDir, "../escape.json")).toThrow(/escapes/);

      const written = [];
      const [writeTool, readTool, listTool] = createRunArtifactTools(tmpDir, (rel) =>
        written.push(rel),
      );

      const reqArtifact = {
        kind: "requirements",
        runId: "run-1",
        requestTitle: "Auth",
        requestType: "new-app",
        stories: [
          {
            id: "US-1",
            title: "Login",
            description: "User can log in",
            priority: "P0",
            acceptanceCriteriaIds: ["AC-1"],
          },
        ],
        nonFunctionalRequirements: ["HTTPS only"],
      };

      expect(() => ArtifactSchema.parse(reqArtifact)).not.toThrow();
      expect(() => ArtifactSchema.parse({ kind: "requirements" })).toThrow();

      const writeRes = JSON.parse(
        await writeTool.invoke({ filePath: "requirements.json", artifact: reqArtifact }),
      );
      expect(writeRes.ok).toBe(true);
      expect(written).toEqual(["artifacts/requirements.json"]);

      const listRes = JSON.parse(await listTool.invoke({}));
      expect(listRes.artifacts).toEqual(["requirements.json"]);

      const readRes = JSON.parse(await readTool.invoke({ filePath: "requirements.json" }));
      expect(readRes.requestTitle).toBe("Auth");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("executes an offline agent graph run with a mock model and redacts secrets", async () => {
    const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), "office-runs-"));
    const secret = "sk-super-secret-key-9999";
    try {
      // Phase 4: a real run pauses at the first SDLC gate. `autoApprove` keeps
      // this Phase 2 test focused on the graph + redaction contract.
      const result = await executeAgentRun({
        title: "Offline verification app",
        runsRoot: tmpRuns,
        config: { default: { provider: "openai", model: "gpt-4o-mini" } },
        env: { OPENAI_API_KEY: secret },
        modelResolver: async () => new MockChatModel({}),
        autoApprove: true,
      });

      expect(result.run.status).toBe("completed");
      expect(result.run.gates.map((g) => g.id)).toEqual(["G1", "G2", "G3.1", "G4"]);
      expect(fs.existsSync(path.join(result.dir, "run.json"))).toBe(true);
      expect(fs.existsSync(path.join(result.dir, "trace.jsonl"))).toBe(true);

      const runJson = fs.readFileSync(path.join(result.dir, "run.json"), "utf8");
      const traceJsonl = fs.readFileSync(path.join(result.dir, "trace.jsonl"), "utf8");
      expect(runJson).not.toContain(secret);
      expect(traceJsonl).not.toContain(secret);

      const manager = new RunManager(tmpRuns);
      expect(manager.listRuns()).toHaveLength(1);
    } finally {
      fs.rmSync(tmpRuns, { recursive: true, force: true });
    }
  });

  test("redacts secrets from errors when model resolution fails", async () => {
    const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), "office-runs-err-"));
    const secret = "sk-leak-check-7777";
    try {
      await expect(
        executeAgentRun({
          title: "Failing run",
          runsRoot: tmpRuns,
          config: { default: { provider: "openai", model: "gpt-4o-mini" } },
          env: { OPENAI_API_KEY: secret },
          modelResolver: async () => {
            throw new Error(`Provider rejected key ${secret}`);
          },
        }),
      ).rejects.toThrow(/Provider rejected key \[redacted\]/);
    } finally {
      fs.rmSync(tmpRuns, { recursive: true, force: true });
    }
  });

  test("CLI runs --dry-run --json and exits 0", () => {
    const out = execFileSync(
      "npm",
      ["run", "agent", "--", "CLI Dry Run", "--dry-run", "--json"],
      { encoding: "utf8" },
    );
    const jsonStart = out.indexOf("{");
    const parsed = JSON.parse(out.slice(jsonStart));
    expect(parsed.run.status).toBe("dry-run");
    expect(parsed.run.agentsInvolved).toHaveLength(20);
    fs.rmSync(parsed.dir, { recursive: true, force: true });
  });
});
