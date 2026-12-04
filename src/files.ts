/**
 * Where the bytes of uploaded files live: `env.FILES`.
 *
 * This is the part of R2's interface the core uses, with the same shapes, and nothing more. On Workers the R2
 * binding itself is one; on Node it is a directory (src/node/files.ts). A use of anything else of R2 fails the
 * type check.
 */
export interface FileStore {
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, body: ReadableStream<Uint8Array>, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{ objects: { key: string }[]; truncated: boolean }>;
}
