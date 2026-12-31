import { describe, expect, it } from "vitest";
import { clientKey, clientNetwork, UNKNOWN_CLIENT } from "../src/client-key.ts";

const SECRET = "test-secret-not-a-real-key";

describe("clientNetwork", () => {
  it("counts an IPv4 address as itself", () => {
    expect(clientNetwork("203.0.113.7")).toBe("203.0.113.7");
  });

  it("counts every address in an IPv6 /64 as one caller", () => {
    const network = clientNetwork("2001:db8:1:2::1");
    expect(network).toBe("2001:db8:1:2::/64");
    expect(clientNetwork("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(network);
    expect(clientNetwork("2001:0DB8:0001:0002:0:0:0:9")).toBe(network);
    expect(clientNetwork("2001:db8:1:3::1")).not.toBe(network);
  });

  it("expands :: wherever it falls", () => {
    expect(clientNetwork("::1")).toBe("0:0:0:0::/64");
    expect(clientNetwork("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(clientNetwork("2001:db8::5:6:7:8")).toBe("2001:db8:0:0::/64");
  });

  it("reads an IPv4 address in IPv6 spelling as the IPv4 caller it is", () => {
    expect(clientNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientNetwork("::ffff:203.0.113.8")).toBe("203.0.113.8");
  });

  it("refuses anything that is not an address", () => {
    for (const value of ["", "localhost", "1.2.3", "::1]/x", "2001:db8:::1", "12345::"]) {
      expect(clientNetwork(value), value).toBeNull();
    }
  });
});

describe("clientKey", () => {
  it("is stable for one network and different for another", async () => {
    const key = await clientKey("203.0.113.7", SECRET);
    expect(await clientKey("203.0.113.7", SECRET)).toBe(key);
    expect(await clientKey("203.0.113.8", SECRET)).not.toBe(key);
  });

  it("does not contain the address, and cannot be recomputed without the secret", async () => {
    const key = await clientKey("203.0.113.7", SECRET);
    expect(key).not.toContain("203");
    expect(await clientKey("203.0.113.7", "another-secret")).not.toBe(key);
  });

  it("puts callers with no readable address in one shared bucket", async () => {
    for (const ip of [null, undefined, "", "nonsense"]) {
      expect(await clientKey(ip, SECRET)).toBe(UNKNOWN_CLIENT);
    }
  });
});
