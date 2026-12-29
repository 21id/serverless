// Writes Traefik's routes for verified custom domains. It runs apart from the host, so a
// compromised host can name domains but never define a route: only TCP passthrough to
// Caddy is written, and our own zones are refused.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export function traefikConfig(names: unknown[], protectedZones: string[]) {
  const custom = names
    .filter((n): n is string => typeof n === "string" && DOMAIN.test(n))
    .filter((n) => !protectedZones.some((zone) => n === zone || n.endsWith(`.${zone}`)))
    .sort();
  if (!custom.length) return {};
  return {
    tcp: {
      routers: {
        "21id-custom-domains": {
          entryPoints: ["websecure"],
          rule: custom.map((n) => `HostSNI(\`${n}\`)`).join(" || "),
          service: "21id-caddy@file",
          tls: { passthrough: true },
        },
      },
    },
  };
}

/** One round: asks the host for the verified domains and rewrites the file when they changed. */
export async function syncDomains(env: Record<string, string | undefined>, last: string): Promise<string> {
  const zones = ["21id.uz", env.APPS_DOMAIN || "21app.uz", ...(env.PROTECTED_ZONES ?? "").split(",").filter(Boolean)];
  const out = env.OUT_DIR || "/out";
  try {
    const response = await fetch(new URL("/internal/domains", env.HOSTING_URL || "http://21id-host:8080"), {
      headers: { authorization: `Bearer ${env.HOST_INTERNAL_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      proxy: "",
    });
    if (!response.ok) throw new Error(`host answered ${response.status}`);
    // JSON is valid YAML, which is what Traefik reads.
    const next = JSON.stringify(traefikConfig(((await response.json()) as { items: unknown[] }).items, zones), null, 2);
    if (next !== last) {
      writeFileSync(join(out, "21id-custom-domains.tmp"), next);
      renameSync(join(out, "21id-custom-domains.tmp"), join(out, "21id-custom-domains.yml"));
    }
    return next;
  } catch (error) {
    console.error("custom domains:", (error as Error).message);
    return last;
  }
}

if (import.meta.main) {
  for (let last = ""; ; await Bun.sleep(30_000)) last = await syncDomains(process.env, last);
}
