import { expect, test } from "bun:test";
import { hostEnv, webEnv, type State } from "./demo-env.ts";

// The docs studio calls both APIs from the browser: without this origin CORS blocks it.
test("web-app and the host allow the origin the demo docs are served from", () => {
  const state = { ports: { portal: 1, apps: 2, runner: 3, id: 4, docs: 5, site: 6 }, secrets: {} } as State;
  expect(webEnv(state).DOCS_ORIGIN).toBe("http://127.0.0.1:5");
  expect(hostEnv(state, "127.0.0.1").DOCS_ORIGIN).toBe("http://127.0.0.1:5");
});
