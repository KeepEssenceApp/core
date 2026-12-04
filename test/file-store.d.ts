// For the type check of the tests only. Some tests plant an object the way R2 allows and the FileStore interface
// (src/files.ts) leaves out: `env.FILES.put(key, "x")`, a string and no options. On Workers the binding is R2 and
// takes it; on Node test/node/cloudflare-test.ts turns the string into a stream. The interface the application is
// checked against (tsconfig.src.json) does not have this form.
import "../src/files";

declare module "../src/files" {
  interface FileStore {
    put(key: string, body: string): Promise<unknown>;
  }
}
