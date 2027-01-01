import { beforeAll, describe, expect, test } from "bun:test";
import { device, LaunchError, session, verifyLaunch } from "../src/server.ts";

const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const now = 1_800_000_000;
const screen = { id: "t1", kind: "panel-480", name: "Hall", campus: "TAS", location: "", config: { rooms: ["1"] } };
const BODY = '{"view":"home"}';
let key: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };

const pair = async () => (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
async function token(changes: object = {}, typ = "21id-device+jwt", by = key, body = BODY) {
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))).toString("base64url");
  const claims = { iss: "https://app.21id.uz", aud: "app1", iat: now, exp: now + 60, body: hash, device: screen, user: null, ...changes };
  const input = `${enc({ alg: "EdDSA", kid: "k1", typ })}.${enc(claims)}`;
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, by.privateKey, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}
const options = () => ({ appId: "app1", keys: [jwk], now });
const request = (header?: string, body = BODY) =>
  new Request("https://app.example/api/device", { method: "POST", body, headers: header ? { "x-21id-device": header } : {} });

beforeAll(async () => {
  key = await pair();
  jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "k1" };
});

describe("device", () => {
  test("gives the screen 21ID signed, and leaves the body readable", async () => {
    const req = request(await token());
    expect(await device(req, options())).toEqual(screen as never);
    expect(await req.text()).toBe(BODY);
  });

  test("fails loudly, rather than as a stranger, when the keys cannot be fetched", async () => {
    const down = { appId: "app1", now, keysUrl: "https://keys.invalid/device", fetch: async () => new Response(null, { status: 503 }) };
    await expect(device(request(await token()), down)).rejects.toMatchObject({ code: "keys_unavailable" });
  });

  test("is null for anything 21ID did not sign for this app and this body", async () => {
    const forged = [
      request(),
      new Request("https://app.example/api/device", { headers: { "user-agent": "21ID-Terminal/1.0 (panel-480)" } }),
      request("nonsense"),
      request(await token({}, "21id-device+jwt", await pair())),
      request(await token({ aud: "another-app" })),
      request(await token({ exp: now - 120, iat: now - 180 })),
      request(await token(), '{"view":"home","event":"book"}'),
      request(await token({}, "21id-launch+jwt")),
    ];
    for (const req of forged) expect(await device(req, options())).toBeNull();
    // Nor does a device token pass for launch data.
    await expect(verifyLaunch(await token(), options())).rejects.toBeInstanceOf(LaunchError);
  });

  test("session() carries the screen next to the student", async () => {
    const calls: string[] = [];
    const original = globalThis.fetch;
    process.env.TWENTYONE_RPC_URL = "http://rpc.test/rpc";
    process.env.TWENTYONE_RPC_TOKEN = "t";
    process.env.TWENTYONE_APP_ID = "app1";
    const real = Math.floor(Date.now() / 1000);
    process.env.TWENTYONE_LAUNCH_KEYS_URL = "http://keys.test/device";
    globalThis.fetch = (async (input: Request | string | URL) => {
      calls.push(String(input));
      return String(input).includes("keys.test") ? Response.json({ keys: [jwk] }) : Response.json({ result: { sub: "s1", nickname: "ada" } });
    }) as typeof fetch;
    try {
      const req = request(await token({ iat: real, exp: real + 60 }));
      req.headers.set("authorization", "Bearer 21mini_x");
      expect(await session(req)).toEqual({ token: "21mini_x", user: { sub: "s1", nickname: "ada" }, device: screen } as never);
    } finally {
      globalThis.fetch = original;
      for (const name of ["TWENTYONE_RPC_URL", "TWENTYONE_RPC_TOKEN", "TWENTYONE_APP_ID", "TWENTYONE_LAUNCH_KEYS_URL"]) delete process.env[name];
    }
  });
});
