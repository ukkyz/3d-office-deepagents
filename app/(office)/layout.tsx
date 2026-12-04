import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./office.css";

export const metadata: Metadata = {
  title: "Enterprise Agent Office — Multi-Agent SDLC Simulator",
};

export default function OfficeLayout({ children }: { children: ReactNode }) {
  return children;
}
