import { beforeAll, describe, expect, test } from "bun:test";
import { LaunchError, verifyLaunch } from "../src/server.ts";

const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const now = 1_800_000_000;
const claims = { iss: "https://app.21id.uz", aud: "app1", sub: "s1", nickname: "ada", iat: now, exp: now + 300, jti: "j", scopes: [] };
let key: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };

async function pair() {
  return (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
}
async function sign(body: object = claims, header: object = { alg: "EdDSA", kid: "k1", typ: "21id-launch+jwt" }, by = key) {
  const input = `${enc(header)}.${enc(body)}`;
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, by.privateKey, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(sig).toString("base64url")}`;
}
const check = (token: string) => verifyLaunch(token, { appId: "app1", keys: [jwk], now });
const code = async (p: Promise<unknown>) =>
  p.then(() => "accepted", (e) => (e instanceof LaunchError ? e.code : `other:${e}`));

beforeAll(async () => {
  key = await pair();
  jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "k1" };
});

describe("verifyLaunch", () => {
  test("accepts a genuine launch", async () => {
    expect((await check(await sign())).nickname).toBe("ada");
  });
  test("rejects a forged signature and altered claims", async () => {
    expect(await code(check(await sign(claims, undefined, await pair())))).toBe("bad_signature");
    const [h, , s] = (await sign()).split(".");
    expect(await code(check(`${h}.${enc({ ...claims, sub: "other" })}.${s}`))).toBe("bad_signature");
  });
  test("rejects wrong alg, typ, unknown key and garbage", async () => {
    for (const alg of ["none", "HS256", "RS256"])
      expect(await code(check(await sign(claims, { alg, kid: "k1", typ: "21id-launch+jwt" })))).toBe("bad_header");
    expect(await code(check(await sign(claims, { alg: "EdDSA", kid: "k1", typ: "JWT" })))).toBe("bad_header");
    expect(await code(check(await sign(claims, { alg: "EdDSA", kid: "k2", typ: "21id-launch+jwt" })))).toBe("unknown_key");
    expect(await code(check("a.b"))).toBe("malformed");
  });
  test("rejects wrong audience, issuer and expired launches", async () => {
    expect(await code(check(await sign({ ...claims, aud: "app2" })))).toBe("wrong_audience");
    expect(await code(check(await sign({ ...claims, iss: "https://evil.example" })))).toBe("wrong_issuer");
    expect(await code(check(await sign({ ...claims, exp: now - 60 })))).toBe("expired");
    expect(await code(check(await sign({ ...claims, iat: now + 120, exp: now + 420 })))).toBe("not_yet_valid");
  });
  test("fetches the published keys once and caches them", async () => {
    let calls = 0;
    const fetch = async () => (calls++, Response.json({ keys: [jwk] }));
    const options = { appId: "app1", now, fetch, keysUrl: "https://keys.test/a" };
    await verifyLaunch(await sign(), options);
    await verifyLaunch(await sign(), options);
    expect(calls).toBe(1);
  });
});
