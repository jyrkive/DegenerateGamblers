// Fetch and response fakes shared by the chat client tests: a scripted fetch, plain JSON replies, and streamed replies in
// the server-sent event and newline-delimited framings.

export interface Call {
  url: string;
  init: RequestInit;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

// Answers fetch calls from a fixed list. An Error entry rejects the call; a Response is returned as is.
export function fakeFetch(answers: (Response | Error)[]): { fn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: urlOf(input), init: init ?? {} });
    const next = answers.shift();
    if (next === undefined) {
      return Promise.reject(new Error("no fake answer left"));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }) as typeof fetch;
  return { fn, calls };
}

export function json(body: unknown, status = 200, headers: [string, string][] = []): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: [["content-type", "application/json"], ...headers],
  });
}

// Server-sent events as the API writes them: one "data:" line per payload, and a blank line after each.
export function sse(...payloads: string[]): string {
  return payloads.map((payload) => `data: ${payload}\n\n`).join("");
}

// Newline-delimited JSON as the API writes it: one object per line.
export function ndjson(...lines: string[]): string {
  return lines.map((line) => `${line}\n`).join("");
}

// A streamed reply whose bytes arrive in pieces of chunkSize bytes, so a piece can split a line, a field or a character.
export function streamResponse(text: string, contentType: string, chunkSize = Number.MAX_SAFE_INTEGER): Response {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
  return new Response(body, { status: 200, headers: [["content-type", contentType]] });
}

// A fetch whose body sends the text and then errors when the request's signal aborts, as fetch does.
export function abortableFetch(text: string, contentType: string): typeof fetch {
  const fetchFn: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("The operation was aborted.", "AbortError"));
        });
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: [["content-type", contentType]] }));
  };
  return fetchFn;
}
