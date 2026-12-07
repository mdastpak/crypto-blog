import { describe, expect, it, vi } from "vitest";
import { isPrivateAddress, resolveAndCheck, METADATA_IP } from "./ip-guard.ts";

describe("ip-guard", () => {
  describe("isPrivateAddress", () => {
    it("returns true for RFC 1918 private addresses", () => {
      expect(isPrivateAddress("10.0.0.1")).toBe(true);
      expect(isPrivateAddress("10.255.255.255")).toBe(true);
      expect(isPrivateAddress("172.16.0.1")).toBe(true);
      expect(isPrivateAddress("172.31.255.255")).toBe(true);
      expect(isPrivateAddress("192.168.0.1")).toBe(true);
      expect(isPrivateAddress("192.168.255.255")).toBe(true);
    });

    it("returns true for loopback addresses", () => {
      expect(isPrivateAddress("127.0.0.1")).toBe(true);
      expect(isPrivateAddress("127.255.255.255")).toBe(true);
      expect(isPrivateAddress("::1")).toBe(true);
    });

    it("returns true for link-local addresses", () => {
      expect(isPrivateAddress("169.254.0.1")).toBe(true);
      expect(isPrivateAddress("169.254.255.255")).toBe(true);
      expect(isPrivateAddress("fe80::1")).toBe(true);
      expect(isPrivateAddress("fe80::ffff:ffff:ffff:ffff")).toBe(true);
    });

    it("returns true for CGNAT addresses", () => {
      expect(isPrivateAddress("100.64.0.1")).toBe(true);
      expect(isPrivateAddress("100.127.255.255")).toBe(true);
    });

    it("returns true for ULA IPv6 addresses", () => {
      expect(isPrivateAddress("fc00::1")).toBe(true);
      expect(isPrivateAddress("fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(true);
    });

    it("returns true for unspecified address", () => {
      expect(isPrivateAddress("::")).toBe(true);
      expect(isPrivateAddress("0.0.0.0")).toBe(true);
    });

    it("returns true for cloud metadata IP", () => {
      expect(isPrivateAddress(METADATA_IP)).toBe(true);
    });

    it("returns false for public IPv4 addresses", () => {
      expect(isPrivateAddress("8.8.8.8")).toBe(false);
      expect(isPrivateAddress("1.1.1.1")).toBe(false);
      expect(isPrivateAddress("203.0.113.1")).toBe(false);
    });

    it("returns false for public IPv6 addresses", () => {
      expect(isPrivateAddress("2001:4860:4860::8888")).toBe(false);
      expect(isPrivateAddress("2606:4700:4700::1111")).toBe(false);
    });

    it("returns false for edge cases near private ranges", () => {
      expect(isPrivateAddress("9.255.255.255")).toBe(false);
      expect(isPrivateAddress("11.0.0.0")).toBe(false);
      expect(isPrivateAddress("172.15.255.255")).toBe(false);
      expect(isPrivateAddress("172.32.0.0")).toBe(false);
      expect(isPrivateAddress("192.167.255.255")).toBe(false);
      expect(isPrivateAddress("192.169.0.0")).toBe(false);
      expect(isPrivateAddress("169.253.255.255")).toBe(false);
      expect(isPrivateAddress("169.255.0.0")).toBe(false);
      expect(isPrivateAddress("100.63.255.255")).toBe(false);
      expect(isPrivateAddress("100.128.0.0")).toBe(false);
    });
  });

  describe("resolveAndCheck", () => {
    it("resolves public hostname and returns public IP", async () => {
      const dns = await import("node:dns");
      vi.spyOn(dns.promises, "resolve4").mockResolvedValue(["93.184.216.34"]);
      vi.spyOn(dns.promises, "resolve6").mockRejectedValue(new Error("ENODATA"));
      const result = await resolveAndCheck("example.com", false);
      expect(result.family).toBe(4);
      expect(result.address).toBe("93.184.216.34");
      expect(isPrivateAddress(result.address)).toBe(false);
    });

    it("throws when all resolved addresses are private", async () => {
      const dns = await import("node:dns");
      vi.spyOn(dns.promises, "resolve4").mockResolvedValue(["127.0.0.1"]);
      vi.spyOn(dns.promises, "resolve6").mockRejectedValue(new Error("ENODATA"));
      await expect(resolveAndCheck("localhost", false)).rejects.toThrow("all resolved addresses for localhost are private or loopback");
    });

    it("allows private addresses when allowPrivate is true", async () => {
      const dns = await import("node:dns");
      vi.spyOn(dns.promises, "resolve4").mockResolvedValue(["127.0.0.1"]);
      vi.spyOn(dns.promises, "resolve6").mockRejectedValue(new Error("ENODATA"));
      const result = await resolveAndCheck("localhost", true);
      expect(result.address).toBe("127.0.0.1");
      expect(isPrivateAddress(result.address)).toBe(true);
    });
  });
});