import Link from "next/link";

const CARDS = [
  {
    href: "/traces",
    title: "AI API traces",
    text: "Every outbound model call with request headers, request body, response and prompt/completion/total token usage.",
  },
  {
    href: "/office",
    title: "3D office editor",
    text: "Rename rooms, move and recolour the floor plan, edit agent roles and reporting lines, then reload the live office.",
  },
  {
    href: "/context",
    title: "Context construction",
    text: "A Mermaid diagram of how an agent's system prompt, binding, tools and run input become one provider request.",
  },
  {
    href: "/workflow",
    title: "Project workflow",
    text: "The SDLC the office runs, its gates, and the Phase 0–7 integration roadmap as Mermaid diagrams.",
  },
];

export default function Home() {
  return (
    <div>
      <h1>Office Console</h1>
      <p className="muted">
        Observability and configuration for the 3D agent office. The console talks to the local API on port 8787;
        the simulated office keeps running exactly as before.
      </p>
      <div className="cards" style={{ marginTop: 18 }}>
        {CARDS.map((card) => (
          <Link key={card.href} href={card.href} className="card">
            <h2>{card.title}</h2>
            <p className="muted">{card.text}</p>
          </Link>
        ))}
      </div>
      <h3>Run</h3>
      <pre>{`npm run dev:all     # API on 8787 + Next.js console on 3000
# or separately:
npm run dev         # Hono API + 3D office on 8787
npm run dev:web     # Next.js console on 3000`}</pre>
    </div>
  );
}