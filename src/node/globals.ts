// The two globals of the Workers runtime that the core uses and Node does not have.
// Import this module once, before anything that handles a request.
import { HTMLRewriter as Rewriter, type ElementHandlers } from "html-rewriter-wasm";

/** Workers' FixedLengthStream: passes bytes through and fails unless exactly `length` of them arrive. */
class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > length) controller.error(new TypeError("Attempt to write too many bytes through a FixedLengthStream."));
        else controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== length) controller.error(new TypeError("FixedLengthStream did not see all expected bytes before close()."));
      },
    });
  }
}

/** Workers' HTMLRewriter (`new HTMLRewriter().on(selector, handlers).transform(response)`) over lol-html. */
class HTMLRewriter {
  readonly #elements: [string, ElementHandlers][] = [];
  readonly #documents: Parameters<Rewriter["onDocument"]>[0][] = [];

  on(selector: string, handlers: ElementHandlers): this {
    this.#elements.push([selector, handlers]);
    return this;
  }

  onDocument(handlers: Parameters<Rewriter["onDocument"]>[0]): this {
    this.#documents.push(handlers);
    return this;
  }

  transform(response: Response): Response {
    if (!response.body) return response;
    const elements = this.#elements;
    const documents = this.#documents;
    let rewriter: Rewriter | undefined;
    const free = () => {
      rewriter?.free();
      rewriter = undefined;
    };
    const stream = new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        rewriter = new Rewriter((chunk) => {
          // The sink's chunk is a view of the rewriter's memory: copy it before it is reused.
          if (chunk.byteLength > 0) controller.enqueue(chunk.slice());
        });
        for (const [selector, handlers] of elements) rewriter.on(selector, handlers);
        for (const handlers of documents) rewriter.onDocument(handlers);
      },
      async transform(chunk) {
        try {
          await rewriter!.write(chunk);
        } catch (e) {
          free();
          throw e;
        }
      },
      async flush() {
        try {
          await rewriter!.end();
        } finally {
          free();
        }
      },
    });
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(response.body.pipeThrough(stream), { status: response.status, statusText: response.statusText, headers });
  }
}

const g = globalThis as Record<string, unknown>;
g.FixedLengthStream ??= FixedLengthStream;
g.HTMLRewriter ??= HTMLRewriter;
