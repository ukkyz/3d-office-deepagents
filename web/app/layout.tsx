import type { Metadata } from "next";
import type { ReactNode } from "react";
import Nav from "../components/Nav";
import "./globals.css";

export const metadata: Metadata = {
  title: "Office Console · 3d-office-deepagents",
  description: "Trace AI calls, edit the 3D office, and inspect context and workflow diagrams.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <Nav />
          <main className="content">{children}</main>
        </div>
      </body>
    </html>
  );
}