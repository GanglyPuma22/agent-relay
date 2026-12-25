import { describe, expect, test } from "bun:test";
import {
  clientIp,
  newEnrollCode,
  newToken,
  normalizeEnrollCode,
  sha256hex,
} from "../src/server/auth.ts";

describe("newEnrollCode", () => {
  test("format is XXXX-XXXX-XXXX", () => {
    const code = newEnrollCode();
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  });

  test("alphabet excludes I, L, O, U", () => {
    for (let i = 0; i < 200; i++) {
      const code = newEnrollCode().replace(/-/g, "");
      expect(code).not.toMatch(/[ILOU]/);
    }
  });

  test("codes are not all identical", () => {
    const codes = new Set(Array.from({ length: 20 }, () => newEnrollCode()));
    expect(codes.size).toBeGreaterThan(1);
  });
});

describe("newToken", () => {
  test("starts with hub_ and is base64url", () => {
    const token = newToken();
    expect(token.startsWith("hub_")).toBe(true);
    expect(token.slice(4)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test("tokens differ", () => {
    expect(newToken()).not.toBe(newToken());
  });
});

describe("sha256hex", () => {
  test("known vector", () => {
    expect(sha256hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("deterministic", () => {
    expect(sha256hex("abc")).toBe(sha256hex("abc"));
  });
});

describe("clientIp", () => {
  function stubServer(address: string) {
    return { requestIP: () => ({ address }) };
  }

  test("trusts XFF only when socket is loopback", () => {
    const req = new Request("http://x", { headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" } });
    // The proxy appends the address it saw; earlier entries are client-supplied.
    expect(clientIp(req, stubServer("127.0.0.1"))).toBe("5.6.7.8");
  });

  test("ignores XFF when socket is not loopback", () => {
    const req = new Request("http://x", { headers: { "x-forwarded-for": "1.2.3.4" } });
    expect(clientIp(req, stubServer("9.9.9.9"))).toBe("9.9.9.9");
  });

  test("no XFF header falls back to socket ip", () => {
    const req = new Request("http://x");
    expect(clientIp(req, stubServer("127.0.0.1"))).toBe("127.0.0.1");
  });

  test("::1 loopback also trusted", () => {
    const req = new Request("http://x", { headers: { "x-forwarded-for": "1.2.3.4" } });
    expect(clientIp(req, stubServer("::1"))).toBe("1.2.3.4");
  });
});

describe("normalizeEnrollCode", () => {
  test("accepts lowercase, spaces and missing dashes", () => {
    expect(normalizeEnrollCode(" xvq2 9k3m-7rtz ")).toBe("XVQ2-9K3M-7RTZ");
  });

  test("maps Crockford look-alikes O→0 and I/L→1", () => {
    expect(normalizeEnrollCode("OIL0-1111-0000")).toBe("0110-1111-0000");
  });

  test("a generated code is already canonical", () => {
    const code = newEnrollCode();
    expect(normalizeEnrollCode(code)).toBe(code);
  });
});

describe("clientIp spoofing", () => {
  test("a client-prepended XFF entry is ignored behind the proxy", () => {
    const req = new Request("http://x", {
      headers: { "x-forwarded-for": "100.64.0.99, 100.64.0.5" },
    });
    const server = { requestIP: () => ({ address: "127.0.0.1" }) };
    expect(clientIp(req, server)).toBe("100.64.0.5");
  });
});
