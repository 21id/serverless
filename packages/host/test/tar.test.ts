import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { readArchive } from "../src/tar.ts";
import { targz } from "./helpers.ts";

test("reads regular files", () => {
  const files = readArchive(targz([{ name: "public/", type: "5" }, ["./public/a.txt", "hi"], ["server.js", "x"]]));
  expect([...files.keys()]).toEqual(["public/a.txt", "server.js"]);
});

test.each([
  ["traversal", [{ name: "public/../../etc/passwd", body: "x" }]],
  ["leading traversal", [{ name: "../server.js", body: "x" }]],
  ["absolute path", [{ name: "/etc/passwd", body: "x" }]],
  ["backslash", [{ name: "public\\..\\x", body: "x" }]],
  ["symlink", [{ name: "public/link", type: "2", link: "/data" }]],
  ["hard link", [{ name: "public/link", type: "1", link: "server.js" }]],
  ["character device", [{ name: "public/null", type: "3" }]],
  ["fifo", [{ name: "public/fifo", type: "6" }]],
  ["GNU long name", [{ name: "././@LongLink", type: "L", body: "../x" }]],
  ["pax traversal", [{ name: "h", type: "x", body: "20 path=../../evil\n" }, { name: "public/ok", body: "x" }]],
  ["pax link", [{ name: "h", type: "x", body: "17 linkpath=/etc\n" }, { name: "public/ok", body: "x" }]],
  ["unknown top file", [{ name: "secrets.json", body: "{}" }]],
  ["duplicate by case", [{ name: "public/a", body: "1" }, { name: "public/A", body: "2" }]],
])("refuses %s", (_, entries) => {
  expect(() => readArchive(targz(entries))).toThrow();
});

test("refuses oversized content, bombs and corrupt input", () => {
  expect(() => readArchive(targz([["server.js", "x".repeat(2 * 1024 * 1024 + 1)]]))).toThrow("2 MB");
  expect(() => readArchive(targz(Array.from({ length: 501 }, (_, i) => [`public/${i}`, ""] as [string, string])))).toThrow("500");
  expect(() => readArchive(gzipSync(Buffer.alloc(40 * 1024 * 1024)))).toThrow("unpacks");
  expect(() => readArchive(Buffer.from("not gzip"))).toThrow("gzip");
  expect(() => readArchive(gzipSync(Buffer.alloc(512, 65)))).toThrow();
});
