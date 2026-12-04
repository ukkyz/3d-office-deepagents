// Small JSON helpers shared by the Next.js route handlers.
import { ConfigError } from "./config/store";

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Turns thrown service errors into the JSON envelope the UI expects. */
export async function handle(fn: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    const message = errorMessage(err);
    console.error("[api]", message);
    return json({ ok: false, error: message }, err instanceof ConfigError ? 400 : 500);
  }
}
