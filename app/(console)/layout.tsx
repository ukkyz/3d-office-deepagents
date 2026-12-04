import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import ConsoleLogin from "../../components/ConsoleLogin";
import Nav from "../../components/Nav";
import { authConfigured, SESSION_COOKIE_NAME, verifySessionToken } from "../../lib/server/auth";
import "./console.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Office Console · 3d-office-deepagents",
  description: "Trace AI calls, edit the 3D office, and inspect context and workflow diagrams.",
};

export default async function ConsoleLayout({ children }: { children: ReactNode }) {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? verifySessionToken(token) : null;

  return (
    <div className="console-root">
      <div className="shell">
        {!session ? (
          <main className="content">
            <ConsoleLogin authConfigured={authConfigured()} />
          </main>
        ) : (
          <>
            <Nav session={{ user: session.user, role: session.role }} />
            <main className="content">{children}</main>
          </>
        )}
      </div>
    </div>
  );
}
