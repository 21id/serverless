import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect } from "node:net";
import { blockList, isPublicAddress, startEgress } from "../src/egress.ts";
import { raw } from "./helpers.ts";

test.each([
  "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.17.0.1", "192.168.1.1", "224.0.0.1", "255.255.255.255",
  "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "ff02::1", "fe80::1%eth0", "203.0.113.9",
])("%s is not public", (address) => expect(isPublicAddress(address)).toBe(false));

test("public addresses pass unless this server owns them", () => {
  expect(isPublicAddress("93.184.216.34")).toBe(true);
  expect(isPublicAddress("2606:4700::1111")).toBe(true);
  const mine = blockList(["93.184.216.34", "2606:4700::/32"]);
  expect(isPublicAddress("93.184.216.34", mine)).toBe(false);
  expect(isPublicAddress("2606:4700::1111", mine)).toBe(false);
});

const dialled: string[] = [];
let proxy: { port: number; stop(): void };
let upstream: ReturnType<typeof Bun.serve>;
let url: string;
let answers = 0;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
      return Response.json({ host: request.headers.get("host"), proxy: request.headers.get("proxy-authorization") });
    },
  });
  proxy = await startEgress(
    {
      authenticate: (token) => (token === "good" ? "app" : undefined),
      async resolve(host) {
        if (host === "public.test") return ["93.184.216.34"];
        if (host === "mixed.test") return ["93.184.216.34", "127.0.0.1"];
        // Rebinding: public on the first answer, private afterwards.
        if (host === "rebind.test") return [answers++ ? "127.0.0.1" : "93.184.216.34"];
        if (host === "inside.test") return ["10.0.0.5"];
        throw new Error("no such host");
      },
      dial(address, port) {
        dialled.push(`${address}:${port}`);
        return connect({ host: "127.0.0.1", port: upstream.port! });
      },
    },
    { port: 0, hostname: "127.0.0.1" },
  );
  url = `http://127.0.0.1:${proxy.port}`;
});
afterAll(() => (proxy.stop(), upstream.stop(true)));

const get = (target: string, token = "good", extra = "") =>
  raw(url, `GET ${target} HTTP/1.1\r\nHost: spoofed\r\nProxy-Authorization: Basic ${btoa("app:" + token)}\r\n${extra}\r\n`);

test("needs the container token", async () => {
  expect(await get("http://public.test/", "wrong")).toStartWith("HTTP/1.1 407");
  expect(await raw(url, "GET http://public.test/ HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 407");
});

test("forwards to the checked address with our Host and no proxy headers", async () => {
  const answer = await get("http://public.test/x");
  expect(answer).toContain('{"host":"public.test","proxy":null}');
  expect(dialled.at(-1)).toBe("93.184.216.34:80");
});

test.each([
  "http://127.0.0.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://127.1/", "http://[::1]/",
  "http://[::ffff:169.254.169.254]/", "http://169.254.169.254/", "http://inside.test/", "http://mixed.test/",
  "http://public.test:8080/", "http://public.test:22/",
])("refuses %s", async (target) => {
  const before = dialled.length;
  expect(await get(target)).toStartWith("HTTP/1.1 403");
  expect(dialled.length).toBe(before);
});

test("refuses other schemes, credentials and CONNECT to private or odd targets", async () => {
  expect(await get("ftp://public.test/")).toStartWith("HTTP/1.1 400");
  expect(await get("http://user@public.test/")).toStartWith("HTTP/1.1 400");
  expect(await get("/relative")).toStartWith("HTTP/1.1 400");
  const auth = `Proxy-Authorization: Basic ${btoa("app:good")}`;
  for (const target of ["inside.test:443", "[::1]:443", "public.test:25", "2130706433:443"]) {
    expect(await raw(url, `CONNECT ${target} HTTP/1.1\r\n${auth}\r\n\r\n`)).toStartWith("HTTP/1.1 403");
  }
});

test("a rebinding name is resolved once and pinned", async () => {
  await get("http://rebind.test/");
  expect(dialled.at(-1)).toBe("93.184.216.34:80");
  expect(await get("http://rebind.test/")).toStartWith("HTTP/1.1 403");
});

test("a redirect to the metadata address is checked again", async () => {
  expect(await get("http://public.test/redirect")).toStartWith("HTTP/1.1 302");
  const response = await fetch("http://public.test/redirect", { proxy: `http://app:good@127.0.0.1:${proxy.port}` });
  expect(response.status).toBe(403);
});
