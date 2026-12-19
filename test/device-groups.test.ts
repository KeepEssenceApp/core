// The rows of signed-in devices (core#186, spec#66, K36): the devices of one kind and one name are one row; a row is
// renamed and revoked as a whole; the rows nobody used for a while are revoked together, after they were listed and
// the user confirmed which.
import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE } from "../src/clock";
import type { Env } from "../src/env";
import { call, connectAssistant, connectDevice, db, loginCode, makeEnv, makeKey, signIn, type Session } from "./helpers";

/** The same person signs in on another browser, or on the same one again. */
async function signInAgain(env: Env, email: string, name: string, client = "web"): Promise<{ token: string; deviceId: string }> {
  const r = await call(env, "POST", "/v1/auth/sessions", { body: { email, code: await loginCode(env, email), device_name: name, client, timezone: "Asia/Shanghai" } });
  if (r.status !== 201) throw new Error("sign-in failed " + r.text);
  return { token: r.json.credential, deviceId: r.json.device.id };
}

const groups = async (env: Env, token: string) => (await call(env, "GET", "/v1/device-groups", { token })).json.groups as any[];
const works = async (env: Env, token: string) => (await call(env, "GET", "/v1/devices/me", { token })).status === 200;
/** Days pass while one device stays in use. */
async function pass(env: Env, user: Session, days: number): Promise<void> {
  for (let left = days; left > 0; left -= 20) {
    advance(Math.min(20, left) * DAY);
    await call(env, "GET", "/v1/devices/me", { token: user.token });
  }
}

describe("K36 the rows of signed-in devices", () => {
  it("K36 rows: the devices of one kind and one name are one row; keys, save devices and assistants are no rows", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    advance(MINUTE);
    const second = await signInAgain(env, ann.email, "Test browser");
    advance(MINUTE);
    const third = await signInAgain(env, ann.email, "  Test browser ");
    advance(MINUTE);
    const phone = await signInAgain(env, ann.email, "Test browser", "phone");
    advance(MINUTE);
    const reader = await connectDevice(env, ann, "read");
    await connectDevice(env, ann, "save");
    await makeKey(env, ann, "writer");
    await makeKey(env, ann, "analyzer");
    await connectAssistant(env, ann, { name: "Helper" });
    await signIn(env, "bob@example.com");

    const rows = await groups(env, ann.token);
    expect(rows).toEqual([
      // The row of the calling device first, then by the last use, the newest first.
      { id: expect.stringMatching(/^dg_[0-9a-f]{32}$/), name: "Test browser", type: "web", created_at: "2026-11-24T04:00:00.000Z", last_used_at: expect.any(String), this_device: true, group_count: 3, stale: false, expired: false },
      { id: expect.stringMatching(/^dg_[0-9a-f]{32}$/), name: "read device", type: "extension", created_at: "2026-11-24T04:04:00.000Z", last_used_at: null, this_device: false, group_count: 1, stale: false, expired: false },
      { id: expect.stringMatching(/^dg_[0-9a-f]{32}$/), name: "Test browser", type: "phone", created_at: "2026-11-24T04:03:00.000Z", last_used_at: null, this_device: false, group_count: 1, stale: false, expired: false },
    ]);
    expect(new Set(rows.map((g) => g.id)).size).toBe(3);
    // The id stands for the kind and the name and says neither.
    expect(rows.map((g) => g.id).join(" ")).not.toMatch(/browser|web|phone/i);
    // The same rows from another device of the first row; from the phone its own row is first.
    expect((await groups(env, second.token)).map((g) => [g.name, g.type, g.this_device])[0]).toEqual(["Test browser", "web", true]);
    expect((await groups(env, phone.token)).map((g) => [g.type, g.this_device])[0]).toEqual(["phone", true]);
    // Only a manage device sees them; no key and no assistant.
    expect((await call(env, "GET", "/v1/device-groups", { token: reader.token })).status).toBe(403);
    expect((await call(env, "GET", "/v1/device-groups")).status).toBe(401);
    expect(await works(env, third.token)).toBe(true);
  });

  it("K36 rows: a row is renamed as a whole; a name another row of the kind has puts the devices into that row", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const second = await signInAgain(env, ann.email, "Test browser");
    const laptop = await signInAgain(env, ann.email, "Old laptop");
    const [mine, other] = await groups(env, ann.token);
    expect([mine!.group_count, other!.name]).toEqual([2, "Old laptop"]);

    const renamed = await call(env, "PATCH", `/v1/device-groups/${mine!.id}`, { token: ann.token, body: { name: "  Work browser " } });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toMatchObject({ name: "Work browser", type: "web", group_count: 2, this_device: true });
    expect(renamed.json.id).not.toBe(mine!.id);
    expect((await db(env, "SELECT name FROM devices WHERE id IN (?, ?)", ann.deviceId, second.deviceId)).map((d) => d.name)).toEqual(["Work browser", "Work browser"]);
    expect((await call(env, "PATCH", `/v1/device-groups/${mine!.id}`, { token: ann.token, body: { name: "Again" } })).status).toBe(404); // the old id names nothing now
    // Into the other row.
    const merged = await call(env, "PATCH", `/v1/device-groups/${other!.id}`, { token: ann.token, body: { name: "Work browser" } });
    expect(merged.json).toMatchObject({ id: renamed.json.id, name: "Work browser", group_count: 3 });
    expect(await groups(env, ann.token)).toHaveLength(1);
    expect(await works(env, laptop.token)).toBe(true);
    // The name of a device: 1 to 60 characters, not empty after trimming.
    for (const [name, status] of [["名".repeat(60), 200], ["名".repeat(61), 400], ["   ", 400], ["", 400]] as [string, number][]) {
      const id = (await groups(env, ann.token))[0]!.id;
      expect(`${name.length}: ${(await call(env, "PATCH", `/v1/device-groups/${id}`, { token: ann.token, body: { name } })).status}`).toBe(`${name.length}: ${status}`);
    }
    expect((await call(env, "PATCH", "/v1/device-groups/dg_nope", { token: ann.token, body: { name: "x" } })).status).toBe(404);
    // Another account's row is not there.
    const bob = await signIn(env, "bob@example.com");
    const bobRow = (await groups(env, bob.token))[0]!.id;
    expect((await call(env, "PATCH", `/v1/device-groups/${bobRow}`, { token: ann.token, body: { name: "Mine" } })).status).toBe(404);
    expect((await call(env, "DELETE", `/v1/device-groups/${bobRow}`, { token: ann.token })).status).toBe(404);
    expect(await works(env, bob.token)).toBe(true);
  });

  it("K36 rows: revoking a row revokes every device in it but the calling one, at once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const second = await signInAgain(env, ann.email, "Test browser");
    const third = await signInAgain(env, ann.email, "Test browser");
    const laptopA = await signInAgain(env, ann.email, "Old laptop");
    const laptopB = await signInAgain(env, ann.email, "Old laptop");
    const [mine, laptops] = await groups(env, ann.token);

    const gone = await call(env, "DELETE", `/v1/device-groups/${laptops!.id}`, { token: ann.token });
    expect([gone.status, gone.json]).toEqual([200, { revoked: 2 }]);
    expect([await works(env, laptopA.token), await works(env, laptopB.token)]).toEqual([false, false]);
    expect((await call(env, "DELETE", `/v1/device-groups/${laptops!.id}`, { token: ann.token })).status).toBe(404); // no such row any more

    // Its own row: the others go, the calling device stays, so the account is never left without a manage device.
    const own = await call(env, "DELETE", `/v1/device-groups/${mine!.id}`, { token: ann.token });
    expect(own.json).toEqual({ revoked: 2 });
    expect([await works(env, ann.token), await works(env, second.token), await works(env, third.token)]).toEqual([true, false, false]);
    expect((await groups(env, ann.token)).map((g) => [g.id, g.group_count, g.this_device])).toEqual([[mine!.id, 1, true]]);
    expect((await call(env, "DELETE", `/v1/device-groups/${mine!.id}`, { token: ann.token })).json).toEqual({ revoked: 0 });
    expect(await works(env, ann.token)).toBe(true);
    expect((await db(env, "SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NOT NULL AND credential_hash IS NULL"))[0].n).toBe(4);
  });

  it("K36 rows: the rows not used for 30 days are stale; revoked together only after they were listed and named, and only if still stale", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const twin = await signInAgain(env, ann.email, "Test browser"); // in the calling device's row: never stale
    const laptop = await signInAgain(env, ann.email, "Old laptop");
    const tablet = await signInAgain(env, ann.email, "Old tablet", "phone");
    const reader = await connectDevice(env, ann, "read");
    const saver = await connectDevice(env, ann, "save");
    await pass(env, ann, 29);
    expect((await groups(env, ann.token)).filter((g) => g.stale)).toEqual([]);
    await pass(env, ann, 2);
    const stale = (await groups(env, ann.token)).filter((g) => g.stale);
    expect(stale.map((g) => g.name).sort()).toEqual(["Old laptop", "Old tablet", "read device"]);
    expect((await groups(env, ann.token)).find((g) => g.this_device)).toMatchObject({ stale: false, group_count: 2 });

    // Between the list and the confirmation the tablet is used again: it is passed over.
    expect(await works(env, tablet.token)).toBe(true);
    const mineId = (await groups(env, ann.token)).find((g) => g.this_device)!.id;
    const done = await call(env, "POST", "/v1/device-groups/stale/revoke", { token: ann.token, body: { ids: [...stale.map((g) => g.id), mineId, "dg_unknown"] } });
    expect([done.status, done.json]).toEqual([200, { revoked: 2, groups: 2 }]);
    expect([await works(env, laptop.token), await works(env, reader.token), await works(env, tablet.token), await works(env, twin.token), await works(env, ann.token)]).toEqual([false, false, true, true, true]);
    // A save device is a key and no row: it is not touched by this.
    expect((await call(env, "GET", "/v1/keys", { token: ann.token })).json.keys.map((k: any) => [k.id, k.revoked_at])).toEqual([[saver.deviceId, null]]);
    // Nothing is revoked without ids: the list comes first.
    for (const body of [{}, { ids: [] }, { ids: "all" }, { ids: Array.from({ length: 101 }, (_, i) => `dg_${i}`) }, { ids: [mineId, mineId] }, { ids: [mineId], all: true }]) {
      expect((await call(env, "POST", "/v1/device-groups/stale/revoke", { token: ann.token, body })).status).toBe(400);
    }
    expect((await call(env, "POST", "/v1/device-groups/stale/revoke", { token: ann.token, body: { ids: [mineId] } })).json).toEqual({ revoked: 0, groups: 0 });
    expect((await call(env, "POST", "/v1/device-groups/stale/revoke", { token: tablet.token, body: { ids: [mineId] } })).json).toEqual({ revoked: 0, groups: 0 }); // used a moment ago: not stale
    expect((await call(env, "POST", "/v1/device-groups/stale/revoke", { token: saver.token, body: { ids: [mineId] } })).status).toBe(403);
  });

  it("K36 rows: the row of the calling device is never stale, whatever its row says of its last use", async () => {
    const { listDeviceGroups, revokeStaleDeviceGroups } = await import("../src/handlers/keys");
    const { CONTRACT } = await import("../src/generated/contract");
    const env = makeEnv();
    const ann = await signIn(env);
    const laptop = await signInAgain(env, ann.email, "Old laptop");
    await pass(env, ann, 31);
    // Through the router the calling device was used a moment ago, by the request itself. Here the handlers are
    // called as the router calls them, with a calling device whose row says it was last used 31 days ago: the rule
    // is the handlers' own and does not lean on that.
    await db(env, "UPDATE devices SET last_used_at = created_at WHERE id = ?", ann.deviceId);
    const [user] = await db(env, "SELECT * FROM users WHERE id = ?", ann.userId);
    const [device] = await db(env, "SELECT * FROM devices WHERE id = ?", ann.deviceId);
    const cx = (operationId: string, more: object = {}) =>
      ({ env, op: CONTRACT.operations.find((o) => o.operationId === operationId)!, lang: "en", origin: "https://core.test", user, device, path: {}, query: {}, body: {}, ...more }) as any;
    const rows = ((await listDeviceGroups(cx("listDeviceGroups"))) as any).body.groups as any[];
    expect(rows.map((g) => [g.name, g.this_device, g.stale])).toEqual([["Test browser", true, false], ["Old laptop", false, true]]);
    const done = (await revokeStaleDeviceGroups(cx("revokeStaleDeviceGroups", { body: { ids: rows.map((g) => g.id) } }))) as any;
    expect(done.body).toEqual({ revoked: 1, groups: 1 });
    expect((await db(env, "SELECT id FROM devices WHERE revoked_at IS NOT NULL")).map((d) => d.id)).toEqual([laptop.deviceId]);
  });

  it("K36 rows: a device idle for 90 days stays in its row, marked expired, until it is revoked", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const laptop = await signInAgain(env, ann.email, "Old laptop");
    await pass(env, ann, 91);
    expect(await works(env, laptop.token)).toBe(false);
    const row = (await groups(env, ann.token)).find((g) => g.name === "Old laptop");
    expect(row).toMatchObject({ group_count: 1, stale: true, expired: true });
    expect((await groups(env, ann.token)).find((g) => g.this_device)).toMatchObject({ expired: false, stale: false });
    // The list of devices never showed such a device; the row is how the user gets rid of it.
    expect((await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices.map((d: any) => d.id)).toEqual([ann.deviceId]);
    expect((await call(env, "POST", "/v1/device-groups/stale/revoke", { token: ann.token, body: { ids: [row.id] } })).json).toEqual({ revoked: 1, groups: 1 });
    expect(await groups(env, ann.token)).toHaveLength(1);
  });
});
