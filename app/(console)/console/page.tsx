import Link from "next/link";

const CARDS = [
  {
    href: "/runs",
    title: "Delivery runs & gates",
    text: "Start real agent runs, approve or reject each SDLC gate, inspect persisted artifacts and download the playbook + Playwright bundle.",
  },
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
        Observability and configuration for the 3D agent office. Everything runs in this Next.js app: the
        3D office is at <a href="/">/</a> and the console uses the same-origin API routes.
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
      <pre>{`npm run dev         # Next.js app on http://localhost:3000
npm run build       # production build
npm start           # serve the production build`}</pre>
    </div>
  );
}