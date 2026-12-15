import { describe, expect, it } from "vitest";
import { movesServer } from "./integrations";

// Saving a URL that points at another server first asks to drop that server's keys. A URL the
// server refuses moves nothing, so it goes straight to the server and shows its field message.

describe("movesServer", () => {
  const saved = "https://shop.example.com";

  it("is a move to another origin, or a removal", () => {
    expect(movesServer("wooStoreUrl", saved, "https://other.example.com")).toBe(true);
    expect(movesServer("wooStoreUrl", saved, null)).toBe(true);
  });

  it("isn't a move on the same origin, or for a first URL", () => {
    expect(movesServer("wooStoreUrl", saved, "https://shop.example.com/shop")).toBe(false);
    expect(movesServer("wooStoreUrl", null, "https://other.example.com")).toBe(false);
  });

  it("isn't a move for a URL the server refuses", () => {
    expect(movesServer("wooStoreUrl", saved, "http://shop.example.com")).toBe(false);
    expect(movesServer("wooStoreUrl", saved, "https://user:pw@other.example.com")).toBe(false);
    expect(movesServer("wooStoreUrl", saved, "not a url")).toBe(false);
  });

  it("goes by each field's own rules: Lumexia may be plain http on the local network", () => {
    const lumexia = "http://lumexia.lan:8080";
    expect(movesServer("lumexiaBaseUrl", lumexia, "http://192.168.1.20:8080")).toBe(true);
    expect(movesServer("lumexiaBaseUrl", lumexia, "http://lumexia.example.com")).toBe(false);
  });
});
