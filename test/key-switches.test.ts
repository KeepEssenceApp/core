// The three switches of keys and the deployment's own setting for each (core#186; core PR #198, cto's first point):
// where the deployment says nothing a switch has the default of the contract (`x-switches`), where it says on or
// off it is that, and where what is written there cannot be read it is the default again, with one sentence for
// the log that does not repeat the value.
//
// Each case looks at what the core does with the switch, and then at what it reports. Every key and the master
// key here are made while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import { runHourly } from "../src/cron";
import type { Env } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import { keyCopyWarning, SWITCH_NAMES, switchSetting, switchWarnings, type SwitchName } from "../src/services/keys";
import { b64url } from "../src/util";
import { call, db, makeEnv, makeKey, rpc, saveText, signIn, type Session } from "./helpers";

const SETTING: Record<SwitchName, "KEY_COPY" | "ANALYZER_KEY_DELETE" | "KEY_DELETE_KEEPS_TITLE"> = {
  key_copy: "KEY_COPY",
  analyzer_key_delete: "ANALYZER_KEY_DELETE",
  key_delete_keeps_title: "KEY_DELETE_KEEPS_TITLE",
};

/** A value nobody means as on or off. It stands for anything mistyped, a secret put on the wrong line included. */
const MISTYPED = "made-up-value-that-is-no-switch";

const master = `1:${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
/** What the deployment has besides the switch that is looked at: all a switch needs to work when it is on. */
const BESIDES: Record<SwitchName, Partial<Env>> = {
  key_copy: { KEY_MASTER_KEYS: master } as Partial<Env>,
  analyzer_key_delete: {},
  key_delete_keeps_title: { ANALYZER_KEY_DELETE: "1" } as Partial<Env>,
};
const envOf = (name: SwitchName, value: string | undefined) => makeEnv({ ...BESIDES[name], ...(value === undefined ? {} : { [SETTING[name]]: value }) } as Partial<Env>);

let n = 0;
const reported = async (env: Env, user: Session, name: SwitchName) => (await call(env, "GET", "/v1/keys", { token: user.token })).json.switches[name];

/** What the core does while a switch is on (`true`) or off (`false`), and what it reports of it. */
const SEEN: Record<SwitchName, (env: Env, user: Session) => Promise<string>> = {
  key_copy: async (env, user) => {
    const made = await makeKey(env, user, "writer", `Clipper ${++n}`);
    const kept = (await db(env, "SELECT cipher FROM keys WHERE id = ?", made.id))[0].cipher !== null;
    const copied = await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: user.token });
    return `a copy is kept: ${kept}, copying answers ${copied.status}, reported ${await reported(env, user, "key_copy")}`;
  },
  analyzer_key_delete: async (env, user) => {
    const analyzer = await makeKey(env, user, "analyzer", `Reader ${++n}`);
    const id = await saveText(env, user.token, `Text ${n}.`);
    const tools: string[] = (await rpc(env, analyzer.key, "tools/list")).json.result.tools.map((t: any) => t.name);
    const deleted = await call(env, "DELETE", `/v1/items/${id}`, { token: analyzer.key });
    return `delete_item is listed: ${tools.includes("delete_item")}, deleting answers ${deleted.status}, reported ${await reported(env, user, "analyzer_key_delete")}`;
  },
  key_delete_keeps_title: async (env, user) => {
    const analyzer = await makeKey(env, user, "analyzer", `Reader ${++n}`);
    const id = await saveText(env, user.token, `Text ${n}.`, `Title ${n}`);
    const deleted = await call(env, "DELETE", `/v1/items/${id}`, { token: analyzer.key });
    const line = (await call(env, "GET", `/v1/keys/${analyzer.id}/activity`, { token: user.token })).json.entries.find((e: any) => e.item_id === id);
    return `deleting answers ${deleted.status}, the title in the record: ${line.title === null ? "none" : line.title === `Title ${n}` ? "kept" : "another"}, reported ${await reported(env, user, "key_delete_keeps_title")}`;
  },
};
const WHEN: Record<SwitchName, { on: string; off: string }> = {
  key_copy: { on: "a copy is kept: true, copying answers 200, reported true", off: "a copy is kept: false, copying answers 409, reported false" },
  analyzer_key_delete: { on: "delete_item is listed: true, deleting answers 204, reported true", off: "delete_item is listed: false, deleting answers 403, reported false" },
  key_delete_keeps_title: { on: "deleting answers 204, the title in the record: kept, reported true", off: "deleting answers 204, the title in the record: none, reported false" },
};
const warningOf = (name: SwitchName, state: "on" | "off") =>
  `${SETTING[name]} is set to a value that is neither on (1, true, on) nor off (0, false, off): it is taken as not set, so ${name} is ${state}, the default of the contract` +
  (name === "key_copy" && state === "off" ? "; the copies of keys kept so far are removed" : "");

describe.each(SWITCH_NAMES)("K33 switches: %s and the deployment's own setting", (name) => {
  it(`K33 switches: ${name} not set: the default of the contract, which is off; no warning`, async () => {
    expect(CONTRACT.switches[name]).toBe(false);
    const env = envOf(name, undefined);
    expect(await SEEN[name](env, await signIn(env))).toBe(WHEN[name].off);
    expect(await SEEN[name](envOf(name, ""), await signIn(env))).toBe(WHEN[name].off);
    expect([switchSetting(env, name), switchWarnings(env)]).toEqual([null, []]);
  });

  it(`K33 switches: ${name} set on: on; no warning`, async () => {
    const env = envOf(name, "1");
    expect(await SEEN[name](env, await signIn(env))).toBe(WHEN[name].on);
    expect([switchSetting(env, name), switchWarnings(env)]).toEqual([true, []]);
  });

  it(`K33 switches: ${name} set off: off; no warning`, async () => {
    const env = envOf(name, "0");
    expect(await SEEN[name](env, await signIn(env))).toBe(WHEN[name].off);
    expect([switchSetting(env, name), switchWarnings(env)]).toEqual([false, []]);
  });

  it(`K33 switches: ${name} set to a value that cannot be read: as not set, the default of the contract, and one warning without the value`, async () => {
    const env = envOf(name, MISTYPED);
    expect(await SEEN[name](env, await signIn(env))).toBe(WHEN[name].off);
    expect(switchSetting(env, name)).toBe("unreadable");
    expect(switchWarnings(env)).toEqual([warningOf(name, "off")]);
    expect(switchWarnings(env).join("\n")).not.toContain(MISTYPED);
  });

  it(`K33 switches: ${name}: what a missing or unreadable setting falls to is the contract's default whatever that is, and a setting that can be read goes before it`, async () => {
    const was = CONTRACT.switches[name];
    try {
      // The default as the contract would have it after one line of `x-switches` was changed. Nothing else changes.
      CONTRACT.switches[name] = true;
      const user = await signIn(envOf(name, undefined));
      expect(await SEEN[name](envOf(name, undefined), user)).toBe(WHEN[name].on);
      expect(await SEEN[name](envOf(name, MISTYPED), user)).toBe(WHEN[name].on);
      expect(switchWarnings(envOf(name, MISTYPED))).toEqual([warningOf(name, "on")]);
      expect(await SEEN[name](envOf(name, "0"), user)).toBe(WHEN[name].off);
      expect(await SEEN[name](envOf(name, "1"), user)).toBe(WHEN[name].on);
      expect(switchWarnings(envOf(name, "0"))).toEqual([]);
    } finally {
      CONTRACT.switches[name] = was;
    }
    expect(CONTRACT.switches).toEqual({ key_copy: false, analyzer_key_delete: false, key_delete_keeps_title: false });
  });
});

describe("K33 switches: how a setting is read", () => {
  it("K33 switches: three words are on, three are off, letter case and the space around them aside; nothing else is either", () => {
    const read = (value: string | undefined) => switchSetting(makeEnv(value === undefined ? {} : ({ ANALYZER_KEY_DELETE: value } as Partial<Env>)), "analyzer_key_delete");
    for (const value of ["1", "true", "on", " ON ", "True", "\ton\n"]) expect(`${JSON.stringify(value)}: ${read(value)}`).toBe(`${JSON.stringify(value)}: true`);
    for (const value of ["0", "false", "off", " OFF ", "False"]) expect(`${JSON.stringify(value)}: ${read(value)}`).toBe(`${JSON.stringify(value)}: false`);
    for (const value of [undefined, "", "   "]) expect(`${JSON.stringify(value)}: ${read(value)}`).toBe(`${JSON.stringify(value)}: null`);
    for (const value of ["yes", "no", "2", "-1", "enabled", "1 # on", "on;", "tru", "o n", "１", "constructor", "__proto__"]) {
      expect(`${JSON.stringify(value)}: ${read(value)}`).toBe(`${JSON.stringify(value)}: unreadable`);
    }
  });

  it("K33 switches: each unreadable setting has its own sentence, in the order of the switches; one that can be read has none", () => {
    const all = makeEnv({ KEY_DELETE_KEEPS_TITLE: MISTYPED, KEY_COPY: "2", ANALYZER_KEY_DELETE: "yes" } as Partial<Env>);
    expect(switchWarnings(all)).toEqual([warningOf("key_copy", "off"), warningOf("analyzer_key_delete", "off"), warningOf("key_delete_keeps_title", "off")]);
    expect(switchWarnings(makeEnv({ KEY_COPY: "on", ANALYZER_KEY_DELETE: "yes", KEY_DELETE_KEEPS_TITLE: "off" } as Partial<Env>))).toEqual([warningOf("analyzer_key_delete", "off")]);
    expect(switchWarnings(makeEnv())).toEqual([]);
  });

  it("K33 switches: while key_copy is off the server keeps no copy of any key, whatever made it off; while it is on the copies stay", async () => {
    const on = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: master } as Partial<Env>);
    const user = await signIn(on);
    // With the switch on the answer of making a key does not hold it: its text is what copying hands out.
    const textOf = async (id: string): Promise<string> => (await call(on, "POST", `/v1/keys/${id}/copy`, { token: user.token })).json.key;
    const copies = async () => (await db(on, "SELECT COUNT(*) AS n FROM keys WHERE cipher IS NOT NULL OR cipher_version IS NOT NULL"))[0].n;
    const texts: string[] = [];
    let made = 0;
    /** A key with a copy, made while the switch is on. */
    const withCopy = async () => {
      const key = await makeKey(on, user, "writer", `Clipper ${++made}`);
      texts.push(await textOf(key.id));
      expect(await copies()).toBe(1);
      return key;
    };

    // Off, each way a deployment gets there. The copies go at the hourly run, and before anything of the keys is
    // answered; the list reports off and no key can be copied, and nothing brings a copy back.
    const OFF: [string, Partial<Env>][] = [
      ["set off", { KEY_COPY: "0", KEY_MASTER_KEYS: master }],
      ["not set", { KEY_MASTER_KEYS: master }],
      ["a setting that cannot be read", { KEY_COPY: MISTYPED, KEY_MASTER_KEYS: master }],
      ["set on, no master key", { KEY_COPY: "1" }],
      ["set on, a master key that cannot be used", { KEY_COPY: "1", KEY_MASTER_KEYS: "1:mistyped" }],
      ["set on, a master key of the wrong length", { KEY_COPY: "1", KEY_MASTER_KEYS: `1:${b64url(crypto.getRandomValues(new Uint8Array(16)))}` }],
    ] as [string, Partial<Env>][];
    for (const [how, settings] of OFF) {
      const off = makeEnv(settings);
      const first = await withCopy();
      await runHourly(off);
      expect(`${how}, after the hourly run: ${await copies()}`).toBe(`${how}, after the hourly run: 0`);
      const second = await withCopy();
      const listed = (await call(off, "GET", "/v1/keys", { token: user.token })).json;
      expect(`${how}, after the list was read: ${await copies()}`).toBe(`${how}, after the list was read: 0`);
      expect([how, listed.switches.key_copy, listed.keys.some((k: any) => k.can_copy)]).toEqual([how, false, false]);
      const third = await withCopy();
      expect(`${how}: ${(await call(off, "POST", `/v1/keys/${third.id}/copy`, { token: user.token })).status}, ${await copies()}`).toBe(`${how}: 409, 0`);
      // On again: the keys made before have no copy and get none.
      expect(`${how}: ${(await call(on, "POST", `/v1/keys/${third.id}/copy`, { token: user.token })).status}`).toBe(`${how}: 409`);
      const again = (await call(on, "GET", "/v1/keys", { token: user.token })).json.keys;
      expect([first, second, third].map((k) => again.find((x: any) => x.id === k.id).can_copy)).toEqual([false, false, false]);
    }
    // What the server says of it as it starts.
    expect(keyCopyWarning(makeEnv({ KEY_COPY: "1" } as Partial<Env>))).toBe(
      "KEY_COPY is on but KEY_MASTER_KEYS holds no usable master key: the switch is off, keys cannot be copied, no copy is made of a new key, and the copies kept so far are removed",
    );
    expect(switchWarnings(makeEnv({ KEY_COPY: MISTYPED, KEY_MASTER_KEYS: master } as Partial<Env>))).toEqual([warningOf("key_copy", "off")]);

    // On, each way it is on: the copy stays through the hourly run and the reading of the list, and is handed out.
    const kept = await withCopy();
    const text = texts.at(-1)!;
    const second = `2:${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    for (const settings of [{ KEY_COPY: "1", KEY_MASTER_KEYS: master }, { KEY_COPY: " ON ", KEY_MASTER_KEYS: master }, { KEY_COPY: "true", KEY_MASTER_KEYS: `${master},${second}` }] as Partial<Env>[]) {
      const still = makeEnv(settings);
      await runHourly(still);
      const listed = (await call(still, "GET", "/v1/keys", { token: user.token })).json;
      expect([listed.switches.key_copy, listed.keys.find((k: any) => k.id === kept.id).can_copy, await copies()]).toEqual([true, true, 1]);
      expect(((await call(still, "POST", `/v1/keys/${kept.id}/copy`, { token: user.token })).json.key as string) === text).toBe(true);
    }
    // Every key made here goes on working by its hash, with a copy or without.
    for (const [i, t] of texts.entries()) expect(await saveText(on, t, `Saved with key ${i + 1}.`)).toMatch(/^itm_/);
  });
});
