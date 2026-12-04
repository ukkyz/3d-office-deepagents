// Corridor graph + Dijkstra so agents walk through doors and lanes, not walls.
import { ZONES } from './org.js';

const nodes = {};
const adj = {};
const addNode = (k, p) => {
  nodes[k] = p;
  adj[k] ??= [];
};
const link = (a, b) => {
  const d = Math.hypot(nodes[a][0] - nodes[b][0], nodes[a][1] - nodes[b][1]);
  adj[a].push([b, d]);
  adj[b].push([a, d]);
};

const LX = [-16, -8, 0, 8, 16];
const LZ = [-5.5, 5.5];
for (const z of LZ) {
  for (const x of LX) addNode(`L${x}_${z}`, [x, z]);
  for (let i = 0; i < LX.length - 1; i++) link(`L${LX[i]}_${z}`, `L${LX[i + 1]}_${z}`);
}
for (const x of [-8, 8]) {
  addNode(`L${x}_0`, [x, 0]);
  link(`L${x}_-5.5`, `L${x}_0`);
  link(`L${x}_0`, `L${x}_5.5`);
}

export const DOORS = {};
for (const z of Object.values(ZONES)) {
  const [cx, cz] = z.c;
  const north = z.door === 'n';
  const doorZ = cz + (north ? -4.5 : 4.5);
  const entryZ = cz + (north ? -3.4 : 3.4);
  const laneZ = cz > 0 ? 5.5 : -5.5;
  addNode(`R:${z.id}`, [cx, entryZ]);
  addNode(`D:${z.id}`, [cx, doorZ]);
  link(`R:${z.id}`, `D:${z.id}`);
  link(`D:${z.id}`, `L${cx}_${laneZ}`);
  DOORS[z.id] = { x: cx, z: doorZ };
}

function dijkstra(src, dst) {
  const dist = { [src]: 0 };
  const prev = {};
  const todo = new Set(Object.keys(nodes));
  while (todo.size) {
    let u = null;
    for (const k of todo) if (dist[k] !== undefined && (u === null || dist[k] < dist[u])) u = k;
    if (u === null || u === dst) break;
    todo.delete(u);
    for (const [v, w] of adj[u]) {
      if (dist[u] + w < (dist[v] ?? Infinity)) {
        dist[v] = dist[u] + w;
        prev[v] = u;
      }
    }
  }
  const path = [];
  for (let k = dst; k; k = prev[k]) path.unshift(k);
  return path;
}

/** Waypoints (x,z) from a room's entry to the destination spot in another room. */
export function route(fromRoom, toRoom, toPos) {
  const keys = dijkstra(`R:${fromRoom}`, `R:${toRoom}`);
  return [...keys.map((k) => [...nodes[k]]), [...toPos]];
}

export function pathLength(start, pts) {
  let len = 0;
  let p = start;
  for (const q of pts) {
    len += Math.hypot(q[0] - p[0], q[1] - p[1]);
    p = q;
  }
  return len;
}
