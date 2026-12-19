import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const script = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const offlineFile = readFileSync(new URL("../../public/offline.html", import.meta.url), "utf8");
const origin = "https://fixture.invalid";
type FakeFetch = (r: unknown, init?: unknown) => Promise<Response>;
type WorkerEvent = {
  request?: Record<string, unknown>;
  respondWith?(p: Promise<Response>): void;
  waitUntil?(p: Promise<void>): void;
};
function simulate(fetcher: FakeFetch) {
  const handlers: Record<string, (event: WorkerEvent) => void> = {};
  const cache = { addAll: vi.fn().mockResolvedValue(undefined), put: vi.fn().mockResolvedValue(undefined), match: vi.fn().mockResolvedValue(undefined) };
  const caches = {
    open: vi.fn().mockResolvedValue(cache), keys: vi.fn().mockResolvedValue([]), delete: vi.fn().mockResolvedValue(true),
  };
  const self = {
    location: { origin }, skipWaiting: vi.fn(), clients: { claim: vi.fn() },
    addEventListener: (event: string, handler: (e: WorkerEvent) => void) => { handlers[event] = handler; },
  };
  runInNewContext(script, { self, fetch: fetcher, caches, AbortController, setTimeout, clearTimeout, URL, Response });
  function fetch(path: string, mode = "navigate", headers = new Headers()) {
    let pending: Promise<Response> | undefined;
    handlers.fetch({ request: { method: "GET", url: origin + path, mode, headers }, respondWith: p => { pending = p; } });
    return pending;
  }
  function stage(name: string) {
    let pending: Promise<void> | undefined;
    handlers[name]({ waitUntil: p => { pending = p; } });
    return pending;
  }
  return { cache, caches, fetch, stage };
}

describe("public offline fallback with synthetic cache and network", () => {
  it.each(["/admin", "/admin/login", "/admin/analytics?example", "/analytics", "/api/slots", "/future-private-page"])(
    "bypasses %s, with neither network interception nor cache access", (path) => {
      const network = vi.fn(); const w = simulate(network);
      expect(w.fetch(path)).toBeUndefined();
      expect(w.caches.open).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    });
  it("does not intercept authorized, private RSC, or unexpected asset requests", () => {
    const w = simulate(vi.fn());
    expect(w.fetch("/", "navigate", new Headers({ authorization: "synthetic" }))).toBeUndefined();
    expect(w.fetch("/admin?_rsc=abc", "cors")).toBeUndefined();
    expect(w.fetch("/private-image.jpg", "cors")).toBeUndefined();
    expect(w.caches.open).not.toHaveBeenCalled();
  });
  it("never stores successful root HTML, even when parameters are present", async () => {
    const w = simulate(vi.fn().mockResolvedValue(new Response("public page")));
    expect(await (await w.fetch("/?example=1"))?.text()).toBe("public page");
    expect(w.caches.open).not.toHaveBeenCalled();
  });
  it("gives the standalone retry page, not old sessions, if root navigation fails", async () => {
    const w = simulate(vi.fn().mockRejectedValue(new Error("Offline")));
    w.cache.match.mockResolvedValueOnce(new Response(offlineFile));
    const result = await w.fetch("/");
    expect(await result?.text()).toContain("We can’t check volunteer calendars right now.");
    expect(offlineFile).toContain('href="/"');
    expect(w.cache.match).toHaveBeenCalledWith("/offline.html");
  });
  it.each(["private, max-age=2", "no-store", "public, no-store"])("does not cache %s responses even under static paths", async (control) => {
    const w = simulate(vi.fn().mockResolvedValue(new Response("asset", { headers: { "Cache-Control": control } })));
    expect(await (await w.fetch("/_next/static/chunk123.js", "cors"))?.text()).toBe("asset");
    expect(w.cache.put).not.toHaveBeenCalled();
  });
  it("caches a public compiled asset", async () => {
    const w = simulate(vi.fn().mockResolvedValue(new Response("asset", { headers: { "Cache-Control": "public, immutable" } })));
    await w.fetch("/_next/static/chunk123.js", "cors");
    expect(w.cache.put).toHaveBeenCalledOnce();
  });
  it("purges old finder caches on activation but leaves unrelated caches untouched", async () => {
    const w = simulate(vi.fn());
    w.caches.keys.mockResolvedValue(["english-chat-finder-v1-shell","english-chat-finder-v1-runtime","english-chat-finder-v2-shell","english-chat-finder-v2-runtime","another-app"]);
    await w.stage("activate");
    expect(w.caches.delete.mock.calls.flat()).toEqual(["english-chat-finder-v1-shell","english-chat-finder-v1-runtime"]);
  });
  it("precaches only public shell files rather than unclassified navigation HTML", async () => {
    const w = simulate(vi.fn()); await w.stage("install");
    expect(w.cache.addAll).toHaveBeenCalledWith(["/offline.html", "/app-icon.svg", "/manifest.webmanifest"]);
  });
});
