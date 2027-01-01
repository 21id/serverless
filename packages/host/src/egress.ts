// Outbound proxy for app containers: we resolve names, check every address, and connect to it.
import { lookup } from "node:dns/promises";
import { BlockList, connect, createServer, isIP, type Socket } from "node:net";
import { concurrency } from "./limits.ts";

const reserved = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(net, bits);
// IPv6: only global unicast is allowed, minus tunnels and documentation ranges.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const special6 = new BlockList();
special6.addSubnet("2001::", 23, "ipv6");
special6.addSubnet("2001:db8::", 32, "ipv6");
special6.addSubnet("2002::", 16, "ipv6");

/** Extra addresses or CIDRs to refuse, such as this server's public IP. */
export function blockList(entries: string[], name = "EGRESS_BLOCK"): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", bits] = entry.split("/");
    const family = isIP(address) === 6 ? "ipv6" : "ipv4";
    if (!isIP(address)) throw new Error(`${name} entry is not an address: ${entry}`);
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, Number(bits), family);
  }
  return list;
}

export function isPublicAddress(address: string, extra?: BlockList): boolean {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address) && !extra?.check(address);
  if (family !== 6 || address.includes("%")) return false;
  return global6.check(address, "ipv6") && !special6.check(address, "ipv6") && !extra?.check(address, "ipv6");
}

export interface EgressOptions {
  /** The app a proxy token belongs to, or undefined. */
  authenticate(token: string): string | undefined;
  blocked?: BlockList;
  resolve?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => Socket;
  log?: (appId: string, host: string, allowed: boolean) => void;
  connectionsPerMinute?: number;
  bytesPerMinute?: number;
  idleMs?: number;
}

const systemResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export function startEgress(options: EgressOptions, listen: { port: number; hostname: string }) {
  const resolve = options.resolve ?? systemResolve;
  const dial = options.dial ?? ((address, port) => connect({ host: address, port }));
  const perMinute = options.connectionsPerMinute ?? 120;
  const bytes = options.bytesPerMinute ?? 50 * 1024 * 1024;
  const usage = new Map<string, { minute: number; connections: number; bytes: number; open: number }>();
  const sockets = new Set<Socket>();

  const window = (appId: string) => {
    const minute = Math.floor(Date.now() / 60_000);
    let entry = usage.get(appId);
    if (!entry) usage.set(appId, (entry = { minute, connections: 0, bytes: 0, open: 0 }));
    if (entry.minute !== minute) Object.assign(entry, { minute, connections: 0, bytes: 0 });
    return entry;
  };

  async function handle(client: Socket, head: string, rest: Buffer) {
    const refuse = (status: string) => client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    const [requestLine = "", ...lines] = head.split("\r\n");
    const [method, target, version] = requestLine.split(" ");
    if (!method || !target || !version?.startsWith("HTTP/1.")) return refuse("400 Bad Request");
    const headers = lines.map((line) => {
      const colon = line.indexOf(":");
      return [line.slice(0, colon), line.slice(colon + 1).trim()] as const;
    });
    if (headers.some(([name]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) || /[\r\n\0]/.test(headers.map((h) => h[1]).join(""))) {
      return refuse("400 Bad Request");
    }
    const get = (name: string) => headers.filter(([n]) => n.toLowerCase() === name).map(([, v]) => v);
    const auth = get("proxy-authorization")[0] ?? "";
    const decoded = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString() : "";
    const appId = options.authenticate(decoded.slice(decoded.indexOf(":") + 1));
    if (!appId) return refuse('407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="21id"');

    let url: URL;
    try {
      url = new URL(method === "CONNECT" ? `https://${target}` : target);
    } catch {
      return refuse("400 Bad Request");
    }
    if (method === "CONNECT" ? /[/@?#]/.test(target) : url.protocol !== "http:" || url.username || url.password) {
      return refuse("400 Bad Request");
    }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const usageNow = window(appId);
    if (++usageNow.connections > perMinute || usageNow.open >= 32 || usageNow.bytes > bytes) return refuse("429 Too Many Requests");
    if (port !== 80 && port !== 443) return refuse("403 Forbidden");

    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await resolve(host);
    } catch {
      // The same answer as for a private name, so names on our networks cannot be mapped.
      return refuse("403 Forbidden");
    }
    // One private answer refuses the name; the connection uses the address that was checked.
    const allowed = addresses.length > 0 && addresses.every((a) => isPublicAddress(a, options.blocked));
    options.log?.(appId, host, allowed);
    if (!allowed) return refuse("403 Forbidden");
    if (client.destroyed) return;

    const upstream = dial(addresses[0]!, port);
    sockets.add(upstream);
    usageNow.open++;
    const count = (chunk: Buffer) => {
      const current = window(appId);
      current.bytes += chunk.length;
      if (current.bytes > bytes) client.destroy(), upstream.destroy();
    };
    upstream.setTimeout(options.idleMs ?? 30_000, () => upstream.destroy());
    upstream.on("error", () => (upstream.bytesRead ? client.destroy() : refuse("502 Bad Gateway")));
    upstream.on("close", () => {
      sockets.delete(upstream);
      usageNow.open--;
      client.end();
    });
    client.on("close", () => upstream.destroy());
    upstream.once("connect", () => {
      if (method === "CONNECT") {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      } else {
        const kept = headers.filter(([name]) => !/^(host|connection|keep-alive|upgrade|te|proxy-.*)$/i.test(name));
        upstream.write(
          `${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\n` +
            kept.map(([name, value]) => `${name}: ${value}\r\n`).join("") +
            "Connection: close\r\n\r\n",
        );
      }
      if (rest.length) count(rest), upstream.write(rest);
      client.on("data", count);
      upstream.on("data", count);
      client.pipe(upstream);
      upstream.pipe(client, { end: false });
      client.resume();
    });
  }

  // Each app has its own network, so the source address names the app even before it authenticates.
  const connections = concurrency();
  const server = createServer((client) => {
    const release = connections(client.remoteAddress ?? "", 64);
    if (!release) return void client.destroy();
    client.on("close", release);
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    client.setTimeout(options.idleMs ?? 30_000, () => client.destroy());
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffer.length > 16_384) client.destroy();
        return;
      }
      client.off("data", onData);
      client.pause();
      void handle(client, buffer.toString("latin1", 0, end), buffer.subarray(end + 4)).catch(() => client.destroy());
    };
    client.on("data", onData);
  });
  server.maxConnections = 512;
  return new Promise<{ port: number; stop(): void }>((done, fail) => {
    server.once("error", fail);
    server.listen(listen.port, listen.hostname, () =>
      done({
        port: (server.address() as { port: number }).port,
        stop() {
          server.close();
          for (const socket of sockets) socket.destroy();
        },
      }),
    );
  });
}
