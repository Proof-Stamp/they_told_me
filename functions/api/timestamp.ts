import { TimeStampResp } from "pkijs";
import { CNX_TSA_URL, FREETSA_URL } from "../../src/lib/constants";

const MAX_REQUEST_BYTES = 8192;
const MAX_RESPONSE_BYTES = 64 * 1024;
// Leave time for both attempts within the browser's 25 second deadline.
const PRIMARY_TIMEOUT_MS = 8_000;
const BACKUP_TIMEOUT_MS = 12_000;

type PagesContext = { request: Request; env?: { CNX_TSA_ENABLED?: string } };

function plain(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function declaredLengthTooLarge(headers: Headers, maximum: number): boolean {
  const raw = headers.get("content-length");
  if (raw === null) return false;
  const value = Number(raw);
  return Number.isFinite(value) && value > maximum;
}

async function readBounded(stream: ReadableStream<Uint8Array> | null, maximum: number): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maximum) {
        await reader.cancel("body exceeds configured limit").catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function isTemporaryTimestampFailure(bytes: ArrayBuffer): boolean {
  try {
    const { status, timeStampToken } = TimeStampResp.fromBER(bytes);
    const bits = status.failInfo?.valueBlock.valueHexView;
    if (status.status !== 2 || timeStampToken || !bits) return false;

    // RFC 3161 numbers BIT STRING bits from the high bit of the first byte.
    const timeNotAvailable = (bits[1] & 0x02) !== 0; // bit 14
    const systemFailure = (bits[3] & 0x40) !== 0; // bit 25
    return timeNotAvailable || systemFailure;
  } catch {
    return false;
  }
}

async function forwardTimestamp(url: string, body: Uint8Array, timeoutMs: number): Promise<{ response: Response; retryable: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/timestamp-query",
        Accept: "application/timestamp-reply, application/octet-stream",
      },
      body: toArrayBuffer(body),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      return {
        response: plain(`Timestamp authority returned HTTP ${upstream.status}.`, 502),
        retryable: upstream.status === 429 || upstream.status >= 500,
      };
    }
    if (declaredLengthTooLarge(upstream.headers, MAX_RESPONSE_BYTES)) {
      await upstream.body?.cancel("response exceeds configured limit").catch(() => undefined);
      return { response: plain("Timestamp authority returned an invalid response size.", 502), retryable: false };
    }
    const responseBody = await readBounded(upstream.body, MAX_RESPONSE_BYTES);
    if (responseBody === null || responseBody.byteLength === 0) {
      return { response: plain("Timestamp authority returned an invalid response size.", 502), retryable: false };
    }
    const responseBytes = toArrayBuffer(responseBody);
    if (isTemporaryTimestampFailure(responseBytes)) {
      return { response: plain("Timestamp authority reported a temporary failure.", 502), retryable: true };
    }
    const response = new Response(responseBytes, {
      status: 200,
      headers: {
        "Content-Type": "application/timestamp-reply",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
    return { response, retryable: false };
  } catch {
    return { response: plain("Timestamp authority is unavailable.", 502), retryable: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const contentType = context.request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/timestamp-query") return plain("Expected application/timestamp-query.", 415);

  if (declaredLengthTooLarge(context.request.headers, MAX_REQUEST_BYTES)) return plain("Timestamp request is too large.", 413);

  const body = await readBounded(context.request.body, MAX_REQUEST_BYTES);
  if (body === null) return plain("Invalid timestamp request size.", 413);
  if (body.length === 0) return plain("Invalid timestamp request size.", 400);

  const primary = await forwardTimestamp(FREETSA_URL, body, PRIMARY_TIMEOUT_MS);
  if (!primary.retryable || context.env?.CNX_TSA_ENABLED === "false") return primary.response;
  return (await forwardTimestamp(CNX_TSA_URL, body, BACKUP_TIMEOUT_MS)).response;
}

export function onRequest(context: PagesContext): Response | Promise<Response> {
  if (context.request.method !== "POST") {
    return new Response("Method not allowed.", { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
  }
  return onRequestPost(context);
}
