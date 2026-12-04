import type { Metadata } from "next";
import type { ReactNode } from "react";
import Nav from "../../components/Nav";
import "./console.css";

export const metadata: Metadata = {
  title: "Office Console · 3d-office-deepagents",
  description: "Trace AI calls, edit the 3D office, and inspect context and workflow diagrams.",
};

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return (
    <div className="console-root">
      <div className="shell">
        <Nav />
        <main className="content">{children}</main>
      </div>
    </div>
  );
}
