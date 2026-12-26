// Builds 21id.uz for the demo into a folder of its own: the app list, the portal and docs
// links point at this computer. Usage: bun site-build.ts <site> <out> <portal> <docs>
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [site, outDir, portal, docs] = process.argv.slice(2) as [string, string, string, string];
process.env.VITE_APPS_URL = `${portal}/api/public/mini-apps`;
process.env.VITE_CAMPUSES_URL = `${portal}/api/public/campuses`;
// Vite is the site's own dependency, so its location is only known at run time.
const { build } = await import(pathToFileURL(join(site, "node_modules/vite/dist/node/index.js")).href);
await build({
  root: site,
  logLevel: "warn",
  build: { outDir, emptyOutDir: true },
  plugins: [
    {
      name: "21id-local-demo",
      enforce: "pre",
      transform(code: string, id: string) {
        if (!id.startsWith(join(site, "src/"))) return;
        // Demo apps are plain http on *.localhost; the site lists only https ones.
        return code
          .replace("startsWith('https://')", "startsWith('http')")
          .replaceAll("https://app.21id.uz", portal)
          .replaceAll("https://docs.21id.uz", docs);
      },
    },
  ],
});
