// One rule for every way of giving an entry among the devices another name (core#207). Whichever operation is
// asked (`updateDevice`, `updateAssistant`, `renameKey`, `renameDeviceGroup`), and whichever sort of entry it is
// asked for:
//   1. the blanks at the two ends of the name are taken off;
//   2. a name with nothing left is 400, and the entry keeps the name it had;
//   3. what is left is held to the limit, counted in characters (Unicode code points), so a name of exactly the
//      limit with a blank after it is taken, and one character more is 400 with or without the blank.
// Before, a device and an assistant that is no key took a name of nothing but blanks (200, and the name was empty),
// and the limit of the body was held against the name as it came, blanks and all.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import { call, connectAssistant, connectDevice, makeEnv, makeKey, signIn, type Session } from "./helpers";

type Sort = "browser" | "reader" | "old" | "writer" | "analyzer" | "helper";
type Op = "updateDevice" | "updateAssistant" | "renameKey" | "renameDeviceGroup";

/** One entry of each sort `listDevices` has, on one account. */
async function world() {
  const env = makeEnv();
  const ann = await signIn(env); // the browser signed in: a device with the manage tier
  const reader = await connectDevice(env, ann, "read"); // a device that is no key
  const old = await connectDevice(env, ann, "save", "shortcut"); // a device connected earlier, listed as a `writer` key
  const writer = await makeKey(env, ann, "writer"); // made with `createKey`: an entry under the id of the key
  const analyzer = await makeKey(env, ann, "analyzer"); // made with `createKey`: its entry is the assistant
  const helper = await connectAssistant(env, ann, { name: "Helper" }); // an assistant that is no key
  const entry: Record<Sort, string> = {
    browser: ann.deviceId,
    reader: reader.deviceId,
    old: old.deviceId,
    writer: writer.id,
    analyzer: analyzer.view.assistant_id as string,
    helper: helper.assistantId,
  };
  return { env, ann, entry, analyzerKey: analyzer.id as string };
}
type World = Awaited<ReturnType<typeof world>>;

/** The words a name of nothing but blanks is refused in: a key has its own. */
const NAME = "A name is required.";
const KEY = "A name for the key is required.";

/** The row the device with the read tier is in now. A row is named by its name: a new name is a new id. */
async function rowOfReader(w: World): Promise<string> {
  const r = await call(w.env, "GET", "/v1/device-groups", { token: w.ann.token });
  const rows = r.json.groups.filter((g: any) => g.type === "extension");
  expect(rows).toHaveLength(1);
  return `/v1/device-groups/${rows[0].id}`;
}

type Way = { label: string; op: Op; sort: Sort; path: (w: World) => string | Promise<string>; limit: number; blank: string };

/** Every way of renaming an entry, with the limit it holds and the words it refuses a blank name in. */
const WAYS: Way[] = [
  { label: "updateDevice, a device with the manage tier", op: "updateDevice", sort: "browser", path: (w) => `/v1/devices/${w.entry.browser}`, limit: 60, blank: NAME },
  { label: "updateDevice, a device with the read tier", op: "updateDevice", sort: "reader", path: (w) => `/v1/devices/${w.entry.reader}`, limit: 60, blank: NAME },
  { label: "updateDevice, a device with the save tier", op: "updateDevice", sort: "old", path: (w) => `/v1/devices/${w.entry.old}`, limit: 60, blank: NAME },
  { label: "updateDevice, a writer key made with createKey", op: "updateDevice", sort: "writer", path: (w) => `/v1/devices/${w.entry.writer}`, limit: 40, blank: KEY },
  { label: "updateDevice, the assistant of an analyzer key", op: "updateDevice", sort: "analyzer", path: (w) => `/v1/devices/${w.entry.analyzer}`, limit: 40, blank: KEY },
  { label: "updateDevice, an assistant that is no key", op: "updateDevice", sort: "helper", path: (w) => `/v1/devices/${w.entry.helper}`, limit: 60, blank: NAME },
  { label: "updateAssistant, the assistant of an analyzer key", op: "updateAssistant", sort: "analyzer", path: (w) => `/v1/assistants/${w.entry.analyzer}`, limit: 40, blank: KEY },
  { label: "updateAssistant, an assistant that is no key", op: "updateAssistant", sort: "helper", path: (w) => `/v1/assistants/${w.entry.helper}`, limit: 40, blank: NAME },
  { label: "renameKey, a writer key made with createKey", op: "renameKey", sort: "writer", path: (w) => `/v1/keys/${w.entry.writer}`, limit: 40, blank: KEY },
  { label: "renameKey, an analyzer key made with createKey", op: "renameKey", sort: "analyzer", path: (w) => `/v1/keys/${w.analyzerKey}`, limit: 40, blank: KEY },
  { label: "renameKey, a device with the save tier", op: "renameKey", sort: "old", path: (w) => `/v1/keys/${w.entry.old}`, limit: 60, blank: KEY },
  { label: "renameDeviceGroup, the row of a device with the read tier", op: "renameDeviceGroup", sort: "reader", path: rowOfReader, limit: 60, blank: NAME },
];

const rename = async (w: World, way: Way, name: string) => call(w.env, "PATCH", await way.path(w), { token: w.ann.token, body: { name } });

/** The entry as `listDevices` gives it: the name every way of renaming is read back from. */
async function listed(env: Env, ann: Session, id: string): Promise<any> {
  const r = await call(env, "GET", "/v1/devices", { token: ann.token });
  expect(r.status).toBe(200);
  return r.json.devices.find((d: any) => d.id === id);
}
const nameOf = async (w: World, way: Way): Promise<string> => (await listed(w.env, w.ann, w.entry[way.sort])).name;

const chars = (s: string) => [...s].length;

describe("K30 rename: one rule for every way of giving an entry among the devices another name", () => {
  it("K30 rename: the limit a way holds is the smaller of what the entry says (name_max) and what the body of its operation allows", async () => {
    const w = await world();
    const bodyMax = (op: Op): number => CONTRACT.operations.find((o) => o.operationId === op)!.body!.properties.name.maxLength;
    expect([bodyMax("updateDevice"), bodyMax("updateAssistant"), bodyMax("renameKey"), bodyMax("renameDeviceGroup")]).toEqual([60, 40, 60, 60]);
    const held: Record<string, number> = {};
    for (const way of WAYS) {
      const says: number = (await listed(w.env, w.ann, w.entry[way.sort])).name_max;
      expect([way.label, Math.min(says, bodyMax(way.op))]).toEqual([way.label, way.limit]);
      held[way.label] = way.limit;
    }
    expect(held).toEqual({
      "updateDevice, a device with the manage tier": 60,
      "updateDevice, a device with the read tier": 60,
      "updateDevice, a device with the save tier": 60,
      "updateDevice, a writer key made with createKey": 40,
      "updateDevice, the assistant of an analyzer key": 40,
      "updateDevice, an assistant that is no key": 60,
      "updateAssistant, the assistant of an analyzer key": 40,
      // The one way that holds an entry to less than the entry says: the body of `updateAssistant` allows 40.
      "updateAssistant, an assistant that is no key": 40,
      "renameKey, a writer key made with createKey": 40,
      "renameKey, an analyzer key made with createKey": 40,
      "renameKey, a device with the save tier": 60,
      "renameDeviceGroup, the row of a device with the read tier": 60,
    });
  });

  it.each(WAYS)("K30 rename: a name of nothing but blanks is 400 and the entry keeps its name: $label", async (way) => {
    const w = await world();
    const was = await nameOf(w, way);
    expect(was).not.toBe("");
    // Spaces, fullwidth spaces, a tab and a newline, a no-break space, and all of them together.
    for (const blanks of ["   ", "\u3000\u3000", "\t\n", "\u00a0", " \u3000\t\n\u00a0 "]) {
      const r = await rename(w, way, blanks);
      expect([JSON.stringify(blanks), r.status, r.json.error?.code, r.json.error?.message]).toEqual([JSON.stringify(blanks), 400, "bad_request", way.blank]);
      expect(await nameOf(w, way)).toBe(was);
    }
    // No name at all is refused before the handler, by the body of the operation.
    const none = await rename(w, way, "");
    expect([none.status, none.json.error?.code]).toEqual([400, "bad_request"]);
    expect(await nameOf(w, way)).toBe(was);
  });

  it.each(WAYS)("K30 rename: blanks at the ends are not counted: a name of exactly the limit with a blank before or after it is taken, without the blanks: $label", async (way) => {
    const w = await world();
    const padded: [string, (s: string) => string][] = [
      ["甲", (s) => s + " "],
      ["乙", (s) => " " + s],
      ["丙", (s) => s + "\u3000"],
      ["丁", (s) => " \u3000" + s + "\t\n"],
    ];
    for (const [ch, pad] of padded) {
      const kept = ch.repeat(way.limit);
      const r = await rename(w, way, pad(kept));
      expect([ch, r.status, r.json.name]).toEqual([ch, 200, kept]);
      const now = await nameOf(w, way);
      expect([ch, now, chars(now)]).toEqual([ch, kept, way.limit]);
    }
  });

  it.each(WAYS)("K30 rename: one character over the limit is 400, with or without a blank beside it: $label", async (way) => {
    const w = await world();
    // Exactly the limit is taken: what is refused below is refused for the one character more.
    const full = "戊".repeat(way.limit);
    expect((await rename(w, way, full)).status).toBe(200);
    for (const over of ["己".repeat(way.limit + 1), "己".repeat(way.limit + 1) + " ", " " + "己".repeat(way.limit + 1), "己".repeat(way.limit + 1) + "\u3000"]) {
      const r = await rename(w, way, over);
      expect([JSON.stringify(over.slice(-1)), r.status, r.json.error?.code]).toEqual([JSON.stringify(over.slice(-1)), 400, "bad_request"]);
      expect(await nameOf(w, way)).toBe(full);
    }
  });

  it.each(WAYS)("K30 rename: the limit counts characters, not the units a string is stored in, and blanks inside a name stay: $label", async (way) => {
    const w = await world();
    // One character each, two units each: counted in units, a name of half the limit would already be full.
    const faces = "😀".repeat(way.limit);
    expect([faces.length, chars(faces)]).toEqual([way.limit * 2, way.limit]);
    const taken = await rename(w, way, faces);
    expect([taken.status, taken.json.name]).toEqual([200, faces]);
    const over = await rename(w, way, faces + "😀");
    expect([over.status, over.json.error?.code]).toEqual([400, "bad_request"]);
    expect(await nameOf(w, way)).toBe(faces);
    // Only the ends are trimmed.
    const inside = await rename(w, way, "  庚 \u3000辛\t");
    expect([inside.status, inside.json.name]).toEqual([200, "庚 \u3000辛"]);
    expect(await nameOf(w, way)).toBe("庚 \u3000辛");
  });

  it("K30 rename: a request whose name is refused changes nothing else it asked for", async () => {
    const w = await world();
    // A device: the tier asked for beside a name of blanks is not given.
    const device = await listed(w.env, w.ann, w.entry.old);
    const tiered = await call(w.env, "PATCH", `/v1/devices/${w.entry.old}`, { token: w.ann.token, body: { name: " \u3000 ", tier: "read" } });
    expect([tiered.status, tiered.json.error?.message]).toEqual([400, NAME]);
    expect(await listed(w.env, w.ann, w.entry.old)).toEqual(device);
    expect(device).toMatchObject({ tier: "save", key_id: w.entry.old });
    // An assistant that is no key: the steps asked for beside a name of blanks are not taken.
    const helper = await listed(w.env, w.ann, w.entry.helper);
    expect(helper.steps.length).toBeGreaterThan(1);
    const stepped = await call(w.env, "PATCH", `/v1/assistants/${w.entry.helper}`, { token: w.ann.token, body: { name: "\t", steps: [helper.steps[0]] } });
    expect([stepped.status, stepped.json.error?.message]).toEqual([400, NAME]);
    expect(await listed(w.env, w.ann, w.entry.helper)).toEqual(helper);
    // The same two requests with a name are taken, so it was the name that refused them.
    const renamed = await call(w.env, "PATCH", `/v1/devices/${w.entry.old}`, { token: w.ann.token, body: { name: " Reading tablet ", tier: "read" } });
    expect([renamed.status, renamed.json.name, renamed.json.tier, renamed.json.key_id]).toEqual([200, "Reading tablet", "read", null]);
    const fewer = await call(w.env, "PATCH", `/v1/assistants/${w.entry.helper}`, { token: w.ann.token, body: { name: " Second helper ", steps: [helper.steps[0]] } });
    expect([fewer.status, fewer.json.name, fewer.json.steps]).toEqual([200, "Second helper", [helper.steps[0]]]);
  });
});
