// Whether an entry among the devices is a key (core#207): the contract's `Device.key_id` is the id of the key for an
// entry that is one, and null for every other entry. The core used to leave the field out of an entry that is no
// key; it says null now, in every answer that is a device, so that a device has one shape wherever it is answered.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { call, connectAssistant, connectDevice, invite, loginCode, makeEnv, makeKey, signIn, TZ, type Session } from "./helpers";

const devices = async (env: Env, user: Session): Promise<any[]> => (await call(env, "GET", "/v1/devices", { token: user.token })).json.devices;

/** What an answer says of `key_id`: "absent" when the field is not there at all. */
const said = (device: any) => (device && "key_id" in device ? device.key_id : "absent");

describe("K30 key_id: an entry among the devices says whether it is a key", () => {
  it("K30 key_id: in the list a key says its id and every other entry says null; no entry leaves the field out", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    const old = await connectDevice(env, ann, "save", "shortcut");
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const list = await devices(env, ann);
    const of = (id: string) => said(list.find((d) => d.id === id));
    expect(list).toHaveLength(6);
    expect({
      browser: of(ann.deviceId),
      reader: of(reader.deviceId),
      old: of(old.deviceId),
      writer: of(writer.id),
      analyzer: of(analyzer.view.assistant_id),
      helper: of(helper.assistantId),
    }).toEqual({
      browser: null, // a device with the manage tier is no key
      reader: null, // nor is one with the read tier
      old: old.deviceId, // a device with the save tier is listed as a `writer` key under its own id
      writer: writer.id, // a `writer` key the user made
      analyzer: analyzer.id, // the assistant that stands for an `analyzer` key names the key
      helper: null, // an assistant that is no key
    });
  });

  it("K30 key_id: renaming answers the same as the list, and a device says null while its tier is above save", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    const old = await connectDevice(env, ann, "save", "shortcut");
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const patch = async (id: string, body: unknown) => {
      const r = await call(env, "PATCH", `/v1/devices/${id}`, { token: ann.token, body });
      return [r.status, said(r.json)];
    };
    expect(await patch(ann.deviceId, { name: "Browser two" })).toEqual([200, null]);
    expect(await patch(reader.deviceId, { name: "Reader two" })).toEqual([200, null]);
    expect(await patch(old.deviceId, { name: "Shortcut two" })).toEqual([200, old.deviceId]);
    expect(await patch(writer.id, { name: "Clipper two" })).toEqual([200, writer.id]);
    expect(await patch(analyzer.view.assistant_id, { name: "Reader key two" })).toEqual([200, analyzer.id]);
    expect(await patch(helper.assistantId, { name: "Helper two" })).toEqual([200, null]);
    // Raised from the save tier a device is no key any more; lowered again it is one, under the same id.
    expect(await patch(old.deviceId, { tier: "read" })).toEqual([200, null]);
    expect(said((await devices(env, ann)).find((d) => d.id === old.deviceId))).toBeNull();
    expect(await patch(old.deviceId, { tier: "save" })).toEqual([200, old.deviceId]);
    expect(said((await devices(env, ann)).find((d) => d.id === old.deviceId))).toBe(old.deviceId);
  });

  it("K30 key_id: signing in, a short code and a device asking about itself answer a device of the same shape", async () => {
    const env = makeEnv();
    await invite(env, "ann@example.com");
    const session = await call(env, "POST", "/v1/auth/sessions", { body: { email: "ann@example.com", code: await loginCode(env, "ann@example.com"), device_name: "Browser", client: "web", timezone: TZ } });
    expect([session.status, said(session.json.device)]).toEqual([201, null]);
    const token: string = session.json.credential;
    expect(said((await call(env, "GET", "/v1/devices/me", { token })).json.device)).toBeNull();
    // A short code approved with the save tier: the new device is a `writer` key from its first answer on.
    const connect = async (tier: "save" | "read") => {
      const code = await call(env, "POST", "/v1/device-codes", { body: { device_name: `${tier} device`, client: "shortcut", requested_tier: tier } });
      const approved = await call(env, "POST", `/v1/device-codes/${code.json.code}/approve`, { token, body: {} });
      const polled = await call(env, "GET", `/v1/device-codes/${code.json.code}`, { token: code.json.poll_secret });
      const own = await call(env, "GET", "/v1/devices/me", { token: polled.json.grant.credential });
      return { id: approved.json.id as string, answers: [said(approved.json), said(polled.json.grant.device), said(own.json.device)] };
    };
    const saver = await connect("save");
    expect(saver.answers).toEqual([saver.id, saver.id, saver.id]);
    const reader = await connect("read");
    expect(reader.answers).toEqual([null, null, null]);
  });
});
