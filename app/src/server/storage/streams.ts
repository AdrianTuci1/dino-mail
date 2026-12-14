/**
 * Small Web-Streams helpers shared by attachment downloads and the NDJSON
 * backup exporter.
 *
 * Both runtimes are Web-Streams native (Node 22+ and the Workers runtime), so
 * no Node `stream` interop is needed. The helpers exist to keep the routes free
 * of stream plumbing and to isolate the one place `CompressionStream` is
 * feature-detected (Node 22 has it; the Workers runtime exposes it too).
 */

/** Turns an async byte generator into a `ReadableStream` for a Response body. */
export function byteStream(chunks: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const {value, done} = await iterator.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });
}

/** Turns an async string generator into a UTF-8 `ReadableStream`. */
export function textStream(lines: AsyncGenerator<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return byteStream(
    (async function* encode(): AsyncGenerator<Uint8Array> {
      for await (const line of lines) yield encoder.encode(line);
    })(),
  );
}

/** True when the runtime can gzip a stream (Node 22+, Workers). */
export function canGzip(): boolean {
  return typeof CompressionStream === 'function';
}

/** Pipes a byte stream through gzip when available; otherwise returns it as-is. */
export function gzipStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  if (!canGzip()) return stream;
  // The lib.dom `CompressionStream` types its writable side as
  // `WritableStream<BufferSource>`, while `pipeThrough` wants the stream's own
  // chunk type. They are the same stream; the cast only bridges the typings.
  const transform = new CompressionStream('gzip') as unknown as {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  };
  return stream.pipeThrough(transform);
}
