import { BitString } from "asn1js";
import { PKIStatusInfo, TimeStampResp } from "pkijs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequest } from "../functions/api/timestamp";

afterEach(() => vi.unstubAllGlobals());

function streamedBody(chunkSize: number, chunkCount: number, onCancel: () => void, onPull?: () => void): ReadableStream<Uint8Array> {
  let emitted = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      if (emitted >= chunkCount) {
        controller.close();
        return;
      }
      emitted += 1;
      controller.enqueue(new Uint8Array(chunkSize));
    },
    cancel() {
      onCancel();
    },
  });
}

function postWithStream(body: ReadableStream<Uint8Array>): Request {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: { "Content-Type": "application/timestamp-query" },
    body,
    duplex: "half",
  };
  return new Request("https://preview.example/api/timestamp", init);
}

function timestampRejection(failureBit: number): ArrayBuffer {
  const bytes = new Uint8Array(Math.floor(failureBit / 8) + 1);
  bytes[bytes.length - 1] = 0x80 >> (failureBit % 8);
  const failInfo = new BitString({ valueHex: bytes.buffer, unusedBits: 7 - (failureBit % 8) });
  return new TimeStampResp({ status: new PKIStatusInfo({ status: 2, failInfo }) }).toSchema().toBER(false);
}

describe("Cloudflare timestamp relay", () => {
  it("accepts only timestamp-query POSTs and forwards to the fixed authority", async () => {
    const query = new Uint8Array([48, 3, 2, 1, 0]);
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://freetsa.org/tsr");
      expect(init?.method).toBe("POST");
      expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(query);
      expect(init?.redirect).toBe("manual");
      return new Response(new Uint8Array([48, 0]), { status: 200 });
    });
    vi.stubGlobal("fetch", upstream);

    const request = new Request("https://preview.example/api/timestamp", {
      method: "POST",
      headers: { "Content-Type": "application/timestamp-query" },
      body: query,
    });
    const response = await onRequest({ request });
    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("uses the same timestamp query with the fixed backup when FreeTSA returns 500", async () => {
    const query = new Uint8Array([48, 3, 2, 1, 0]);
    const reply = new Uint8Array([48, 0]);
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 500 }))
      .mockResolvedValueOnce(new Response(reply));
    vi.stubGlobal("fetch", upstream);

    const response = await onRequest({ request: postWithStream(new Blob([query]).stream()) });

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(reply);
    expect(upstream.mock.calls.map(([url, init]) => ({ url, bytes: new Uint8Array(init?.body as ArrayBuffer) }))).toEqual([
      { url: "https://freetsa.org/tsr", bytes: query },
      { url: "https://free.tsa.cnx.net.kh/", bytes: query },
    ]);
  });

  it.each([["timeNotAvailable", 14], ["systemFailure", 25]])(
    "tries CNX once when FreeTSA returns %s inside HTTP 200",
    async (_reason, failureBit) => {
      const reply = new Uint8Array([48, 0]);
      const upstream = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(timestampRejection(failureBit)))
        .mockResolvedValueOnce(new Response(reply));
      vi.stubGlobal("fetch", upstream);

      const response = await onRequest({ request: postWithStream(streamedBody(1, 1, () => undefined)) });

      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(reply);
      expect(upstream.mock.calls.map(([url]) => url)).toEqual(["https://freetsa.org/tsr", "https://free.tsa.cnx.net.kh/"]);
    },
  );

  it("does not retry an RFC 3161 badRequest rejection", async () => {
    const rejection = timestampRejection(2);
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(rejection));
    vi.stubGlobal("fetch", upstream);

    const response = await onRequest({ request: postWithStream(streamedBody(1, 1, () => undefined)) });

    expect(await response.arrayBuffer()).toEqual(rejection);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("does not contact CNX when fallback issuance is disabled", async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("unavailable", { status: 500 }));
    vi.stubGlobal("fetch", upstream);

    const response = await onRequest({
      request: postWithStream(streamedBody(1, 1, () => undefined)),
      env: { CNX_TSA_ENABLED: "false" },
    });

    expect(response.status).toBe(502);
    expect(upstream.mock.calls.map(([url]) => url)).toEqual(["https://freetsa.org/tsr"]);
  });

  it("returns an error when both authorities fail", async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("connection failed"))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", upstream);

    const response = await onRequest({ request: postWithStream(streamedBody(1, 1, () => undefined)) });

    expect(response.status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("rejects unrelated methods and content types before an upstream request", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);

    const getResponse = await onRequest({ request: new Request("https://preview.example/api/timestamp") });
    expect(getResponse.status).toBe(405);

    const postResponse = await onRequest({
      request: new Request("https://preview.example/api/timestamp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
    });
    expect(postResponse.status).toBe(415);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects oversized request bodies", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const request = new Request("https://preview.example/api/timestamp", {
      method: "POST",
      headers: { "Content-Type": "application/timestamp-query" },
      body: new Uint8Array(8193),
    });
    const response = await onRequest({ request });
    expect(response.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("stops reading an oversized streamed request without Content-Length and never contacts FreeTSA", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    let cancelled = false;
    let pulls = 0;
    const request = postWithStream(streamedBody(4096, 10, () => { cancelled = true; }, () => { pulls += 1; }));

    const response = await onRequest({ request });

    expect(response.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it("stops reading an oversized streamed upstream response", async () => {
    let cancelled = false;
    let pulls = 0;
    const upstream = vi.fn(async () => new Response(
      streamedBody(16 * 1024, 10, () => { cancelled = true; }, () => { pulls += 1; }),
      { status: 200 },
    ));
    vi.stubGlobal("fetch", upstream);
    const request = new Request("https://preview.example/api/timestamp", {
      method: "POST",
      headers: { "Content-Type": "application/timestamp-query" },
      body: new Uint8Array([48, 0]),
    });

    const response = await onRequest({ request });

    expect(response.status).toBe(502);
    expect(await response.text()).toMatch(/invalid response size/i);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it("does not follow an unexpected upstream redirect", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } })));
    const request = new Request("https://preview.example/api/timestamp", {
      method: "POST",
      headers: { "Content-Type": "application/timestamp-query" },
      body: new Uint8Array([48, 0]),
    });
    const response = await onRequest({ request });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("Timestamp authority returned HTTP 302.");
  });
});
