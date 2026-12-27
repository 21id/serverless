import { expect, test } from "bun:test";
import { join } from "node:path";
import { tarGz } from "@21id/host/tar";
import { tempDir } from "./helpers.ts";

test("the archive holds exactly the given regular files, long paths included", async () => {
  const long = `public/${"a".repeat(90)}/${"b".repeat(60)}.js`;
  const files = [
    { path: "manifest.json", data: new TextEncoder().encode("{}") },
    { path: long, data: new Uint8Array(513).fill(7) },
  ];
  const dir = tempDir();
  await Bun.write(join(dir, "a.tar.gz"), tarGz(files));
  const listed = await Bun.$`tar -tzf a.tar.gz`.cwd(dir).text();
  expect(listed.trim().split("\n")).toEqual(["manifest.json", long]);
  await Bun.$`tar -xzf a.tar.gz`.cwd(dir);
  expect((await Bun.file(join(dir, long)).bytes()).length).toBe(513);
});
