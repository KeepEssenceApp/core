// For the type check of the tests only. Some tests plant an object the way R2 allows and the FileStore interface
// (src/files.ts) leaves out: `env.FILES.put(key, "x")`, a string and no options. On Workers the binding is R2 and
// takes it; on Node test/node/cloudflare-test.ts turns the string into a stream. The interface the application is
// checked against (tsconfig.src.json) does not have this form.
//
// Kept only as long as tsconfig.src.json is: that separate check of src/ is what keeps this form out of the
// application's code (tsconfig.json alone would let it through). When the tsconfig files become one, this file is
// deleted with it, and the two lines of test/admin.test.ts that pass a string (601 and 602) pass a stream instead.
import "../src/files";

declare module "../src/files" {
  interface FileStore {
    put(key: string, body: string): Promise<unknown>;
  }
}
