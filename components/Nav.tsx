"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "../lib/api";

const LINKS = [
  { href: "/runs", label: "Runs & Gates" },
  { href: "/traces", label: "AI Traces" },
  { href: "/office", label: "Office Editor" },
  { href: "/context", label: "Context" },
  { href: "/workflow", label: "Workflow" },
];

export default function Nav() {
  const pathname = usePathname();
  return (
    <header className="topbar">
      <Link href="/console" className="brand">
        Office Console
        <small>3d-office-deepagents</small>
      </Link>
      <nav className="tabs">
        {LINKS.map((link) => (
          <Link key={link.href} href={link.href} className={cx(pathname === link.href && "on")}>
            {link.label}
          </Link>
        ))}
      </nav>
      <span className="right" />
      <a className="badge" href="/" target="_blank" rel="noreferrer">
        open 3D office ↗
      </a>
    </header>
  );
}