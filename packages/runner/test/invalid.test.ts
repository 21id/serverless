import { expect, test } from "bun:test";
import { BadRequest } from "../src/docker.ts";
import { runnerHandler } from "../src/index.ts";

test("a body that is not JSON reaches the engine as no id, which it refuses", async () => {
  const seen: unknown[] = [];
  const handle = runnerHandler("tok", {
    stop: async (id: unknown) => {
      seen.push(id);
      throw new BadRequest("invalid appId");
    },
  } as never);
  const response = await handle(new Request("http://r/v1/stop", { method: "POST", headers: { authorization: "Bearer tok" }, body: "{" }));
  expect([response.status, seen]).toEqual([400, [undefined]]);
});
