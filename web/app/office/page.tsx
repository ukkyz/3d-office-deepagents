"use client";

import { useEffect, useMemo, useState } from "react";
import { getJson, sendJson } from "../../lib/api";

type Zone = { id: string; name: string; c: [number, number]; door: "n" | "s"; color: number };
type Agent = {
  id: string;
  name: string;
  role: string;
  tier: number;
  zone: string;
  boss: string | null;
  duty: string;
};
type OfficeConfig = { zones: Record<string, Zone>; agents: Record<string, Agent> };

const hex = (value: number) => `#${value.toString(16).padStart(6, "0")}`;
const colorNumber = (value: string) => parseInt(value.replace("#", ""), 16);

export default function OfficePage() {
  const [config, setConfig] = useState<OfficeConfig | null>(null);
  const [tab, setTab] = useState<"rooms" | "agents">("rooms");
  const [selectedAgent, setSelectedAgent] = useState("aria");
  const [query, setQuery] = useState("");
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState(0);

  const load = async () => {
    try {
      const body = await getJson<{ config: OfficeConfig }>("/api/office");
      setConfig(body.config);
      setDirty(false);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    load();
  }, []);

  const updateZone = (id: string, patch: Partial<Zone>) => {
    setConfig((current) => {
      if (!current) return current;
      return { ...current, zones: { ...current.zones, [id]: { ...current.zones[id], ...patch } } };
    });
    setDirty(true);
  };

  const updateAgent = (id: string, patch: Partial<Agent>) => {
    setConfig((current) => {
      if (!current) return current;
      return { ...current, agents: { ...current.agents, [id]: { ...current.agents[id], ...patch } } };
    });
    setDirty(true);
  };

  const save = async () => {
    if (!config) return;
    try {
      await sendJson("/api/office", "PUT", { config });
      setDirty(false);
      setMessage("Saved. The 3D office will use this layout on its next load.");
      setPreviewKey((key) => key + 1);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const reset = async () => {
    try {
      const body = await sendJson<{ config: OfficeConfig }>("/api/office/reset", "POST");
      setConfig(body.config);
      setDirty(false);
      setMessage("Restored the default office.");
      setPreviewKey((key) => key + 1);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const agentList = useMemo(() => {
    if (!config) return [];
    const q = query.trim().toLowerCase();
    return Object.values(config.agents).filter(
      (agent) => !q || `${agent.name} ${agent.role} ${agent.id}`.toLowerCase().includes(q),
    );
  }, [config, query]);

  if (!config) {
    return (
      <div>
        <h1>3D office editor</h1>
        {error ? <div className="notice bad">{error} — is the API running on port 8787?</div> : <p className="muted">Loading…</p>}
      </div>
    );
  }

  const agent = config.agents[selectedAgent];
  const zones = Object.values(config.zones);

  return (
    <div>
      <h1>3D office editor</h1>
      <p className="muted">
        Edit room names, positions and colours, plus agent names, roles, tiers and reporting lines. The roster and
        zone ids stay fixed so the simulation and its tests remain valid. Changes are stored in SQLite and applied by
        the office on load.
      </p>
      <div className="toolbar">
        <button className={tab === "rooms" ? "primary" : ""} onClick={() => setTab("rooms")}>Rooms</button>
        <button className={tab === "agents" ? "primary" : ""} onClick={() => setTab("agents")}>Agents</button>
        <span className="right" />
        {dirty && <span className="warn small">unsaved changes</span>}
        <button onClick={() => setPreviewKey((key) => key + 1)}>Reload preview</button>
        <button onClick={reset}>Reset defaults</button>
        <button className="primary" onClick={save} disabled={!dirty}>Save</button>
      </div>
      {error && <div className="notice bad">{error}</div>}
      {message && <div className="notice ok">{message}</div>}
      <div className="split wide-left">
        <div className="pane scroll">
          {tab === "rooms"
            ? zones.map((zone) => (
                <div className="card" key={zone.id} style={{ marginBottom: 10 }}>
                  <div className="row">
                    <h2 style={{ margin: 0 }}>{zone.name}</h2>
                    <span className="badge">{zone.id}</span>
                  </div>
                  <div className="field-grid">
                    <label className="full">Room name
                      <input value={zone.name} onChange={(e) => updateZone(zone.id, { name: e.target.value })} />
                    </label>
                    <label>Centre X
                      <input type="number" value={zone.c[0]} onChange={(e) => updateZone(zone.id, { c: [Number(e.target.value), zone.c[1]] })} />
                    </label>
                    <label>Centre Z
                      <input type="number" value={zone.c[1]} onChange={(e) => updateZone(zone.id, { c: [zone.c[0], Number(e.target.value)] })} />
                    </label>
                    <label>Door
                      <select value={zone.door} onChange={(e) => updateZone(zone.id, { door: e.target.value as "n" | "s" })}>
                        <option value="n">north</option>
                        <option value="s">south</option>
                      </select>
                    </label>
                    <label>Colour
                      <input type="color" value={hex(zone.color)} onChange={(e) => updateZone(zone.id, { color: colorNumber(e.target.value) })} />
                    </label>
                  </div>
                </div>
              ))
            : (
              <div>
                <input placeholder="Filter agents…" value={query} onChange={(e) => setQuery(e.target.value)} />
                <div className="editor-list" style={{ margin: "10px 0" }}>
                  {agentList.map((item) => (
                    <button
                      key={item.id}
                      className={item.id === selectedAgent ? "active" : ""}
                      onClick={() => setSelectedAgent(item.id)}
                    >
                      <b>{item.name}</b> <span className="muted">· {item.role}</span>
                    </button>
                  ))}
                </div>
                {agent && (
                  <div className="card">
                    <div className="row">
                      <h2 style={{ margin: 0 }}>{agent.name}</h2>
                      <span className="badge">{agent.id}</span>
                    </div>
                    <div className="field-grid">
                      <label>Name
                        <input value={agent.name} onChange={(e) => updateAgent(agent.id, { name: e.target.value })} />
                      </label>
                      <label>Role
                        <input value={agent.role} onChange={(e) => updateAgent(agent.id, { role: e.target.value })} />
                      </label>
                      <label>Tier
                        <select value={agent.tier} onChange={(e) => updateAgent(agent.id, { tier: Number(e.target.value) })}>
                          <option value={0}>0 · Executive</option>
                          <option value={1}>1 · Lead</option>
                          <option value={2}>2 · Specialist</option>
                        </select>
                      </label>
                      <label>Room
                        <select value={agent.zone} onChange={(e) => updateAgent(agent.id, { zone: e.target.value })}>
                          {zones.map((zone) => <option key={zone.id} value={zone.id}>{zone.name}</option>)}
                        </select>
                      </label>
                      <label className="full">Reports to
                        <select value={agent.boss ?? ""} onChange={(e) => updateAgent(agent.id, { boss: e.target.value || null })}>
                          <option value="">— nobody (root) —</option>
                          {Object.values(config.agents).filter((a) => a.id !== agent.id).map((a) => (
                            <option key={a.id} value={a.id}>{a.name} · {a.role}</option>
                          ))}
                        </select>
                      </label>
                      <label className="full">Duty
                        <textarea value={agent.duty} onChange={(e) => updateAgent(agent.id, { duty: e.target.value })} />
                      </label>
                    </div>
                  </div>
                )}
              </div>
            )}
        </div>
        <div className="pane">
          <iframe
            key={previewKey}
            className="frame"
            src={`/office-view?v=${previewKey}`}
            title="3D office preview"
          />
          <p className="muted small">
            Preview served by the API on port 8787 through the Next.js proxy. Save, then reload the preview to see
            layout and roster changes.
          </p>
        </div>
      </div>
    </div>
  );
}