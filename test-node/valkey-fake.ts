// A stand-in for a Valkey that can stop answering without Docker: it speaks just enough of the protocol for the
// client to count it as connected, and then, on demand, takes commands and says nothing (what `docker pause` does to
// a real one), or refuses them with an error of the server. When it answers again, the commands it sat on are
// answered first, in order, as a real server does after `docker unpause`.
import { createServer, type Server, type Socket } from "node:net";

export interface FakeValkey {
  url: string;
  /** Every command received, in order, as its words. */
  received: string[][];
  /** True: commands are taken and not answered. Set back to false: the held answers go out, then it answers again. */
  silence(on: boolean): void;
  /**
   * Answer every command but PING and the handshake with this error (`OOM ...`, `LOADING ...`); "" stops it. With
   * `only`, just the commands of those names (upper case): as a real server out of memory refuses the writes alone,
   * so that a transaction is opened, has a queued command refused, and is discarded at EXEC (EXECABORT).
   */
  refuse(error: string, only?: string[]): void;
  close(): Promise<void>;
}

/** Splits what has arrived into whole commands; returns the commands and what is left over. */
function parse(buffer: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = [];
  let at = 0;
  for (;;) {
    let p = at;
    const line = () => {
      const end = buffer.indexOf("\r\n", p);
      if (end < 0) return null;
      const text = buffer.toString("utf8", p, end);
      p = end + 2;
      return text;
    };
    const head = line();
    if (head === null || head[0] !== "*") break;
    const words: string[] = [];
    let whole = true;
    for (let i = 0; i < Number(head.slice(1)); i++) {
      const size = line();
      if (size === null) { whole = false; break; }
      const length = Number(size.slice(1));
      if (buffer.length < p + length + 2) { whole = false; break; }
      words.push(buffer.toString("utf8", p, p + length));
      p += length + 2;
    }
    if (!whole) break;
    commands.push(words);
    at = p;
  }
  return { commands, rest: buffer.subarray(at) };
}

export async function startFakeValkey(): Promise<FakeValkey> {
  const received: string[][] = [];
  const values = new Map<string, string>();
  const sockets = new Set<Socket>();
  const held: (() => void)[] = [];
  let silent = false;
  let refusal = "";
  let refused: string[] | undefined;
  let discard = false; // a command queued in the open transaction was refused

  function answer(words: string[]): string {
    const name = (words[0] ?? "").toUpperCase();
    if (name === "PING") return "+PONG\r\n";
    if (name === "INFO") {
      const text = "# Server\r\nredis_version:9.2.1\r\nloading:0\r\n";
      return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
    }
    if (name === "CLIENT" || name === "SELECT" || name === "HELLO" || name === "AUTH") return "+OK\r\n";
    if (refusal && (!refused || refused.includes(name))) { discard = true; return `-${refusal}\r\n`; }
    if (name === "MULTI") { discard = false; return "+OK\r\n"; }
    if (name === "EXEC") return discard ? "-EXECABORT Transaction discarded because of previous errors.\r\n" : "*0\r\n";
    if (name === "SET") { values.set(words[1]!, words[2]!); return "+OK\r\n"; }
    if (name === "GET") {
      const value = values.get(words[1]!);
      return value === undefined ? "$-1\r\n" : `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
    }
    if (name === "INCR") {
      const next = Number(values.get(words[1]!) ?? "0") + 1;
      values.set(words[1]!, String(next));
      return `:${next}\r\n`;
    }
    return "+OK\r\n";
  }

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { commands, rest } = parse(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const words of commands) {
        received.push(words);
        // Like the real one, a command is applied when it arrives; only the answer waits.
        const reply = answer(words);
        const send = () => { if (!socket.destroyed) socket.write(reply); };
        if (silent) held.push(send);
        else send();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };

  return {
    url: `redis://127.0.0.1:${port}`,
    received,
    silence(on) {
      silent = on;
      if (!on) for (const send of held.splice(0)) send();
    },
    refuse(error, only) { refusal = error; refused = only; },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((r) => server.close(() => r()));
    },
  };
}
