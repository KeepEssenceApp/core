import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE, now } from "../src/clock";
import { runHourly } from "../src/cron";
import { beforeStatement, call, connectDevice, db, loginCode, makeEnv, signIn, TZ } from "./helpers";

const ask = (env: any, tier = "read") => call(env, "POST", "/v1/device-codes", { body: { device_name: "Reader", client: "eink", requested_tier: tier } });

describe("K2 short codes", () => {
  it("K2 short codes: a client shows a code, a manage device approves, and the credential comes back exactly once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const created = await ask(env);
    expect(created.status).toBe(201);
    expect(created.json.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    expect(created.json.approve_url).toContain("https://app.test/approve?code=");
    const { code, poll_secret } = created.json;

    expect((await call(env, "GET", `/v1/device-codes/${code}`, { token: poll_secret })).json).toEqual({ status: "pending" });
    const info = await call(env, "GET", `/v1/device-codes/${code}/request`, { token: ann.token });
    expect(info.json).toMatchObject({ device_name: "Reader", client: "eink", requested_tier: "read" });

    const approved = await call(env, "POST", `/v1/device-codes/${code}/approve`, { token: ann.token, body: {} });
    expect(approved.status).toBe(200);
    expect(approved.json.tier).toBe("read");

    const first = await call(env, "GET", `/v1/device-codes/${code}`, { token: poll_secret });
    expect(first.json.status).toBe("approved");
    const credential = first.json.grant.credential;
    expect((await call(env, "GET", "/v1/devices/me", { token: credential })).json.device.tier).toBe("read");
    // Only once.
    expect((await call(env, "GET", `/v1/device-codes/${code}`, { token: poll_secret })).status).toBe(410);
    // The code and the credential are not stored in the clear.
    const dump = JSON.stringify([await db(env, "SELECT * FROM device_codes"), await db(env, "SELECT * FROM devices")]);
    expect(dump).not.toContain(credential);
    expect(dump).not.toContain(poll_secret);
    expect(dump).not.toContain(code);
  });

  it("K2 short codes: the code alone is not enough to poll; the poll_secret is needed", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const created = await ask(env);
    await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: {} });
    expect((await call(env, "GET", `/v1/device-codes/${created.json.code}`)).status).toBe(401);
    expect((await call(env, "GET", `/v1/device-codes/${created.json.code}`, { token: "guess" })).status).toBe(401);
    expect((await call(env, "GET", `/v1/device-codes/${created.json.code}`, { token: created.json.poll_secret })).json.status).toBe("approved");
  });

  it("K2 short codes: a code lasts 10 minutes", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const created = await ask(env);
    advance(10 * MINUTE + 1000);
    expect((await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: {} })).status).toBe(410);
    expect((await call(env, "GET", `/v1/device-codes/${created.json.code}/request`, { token: ann.token })).status).toBe(410);
    expect((await call(env, "GET", `/v1/device-codes/${created.json.code}`, { token: created.json.poll_secret })).status).toBe(410);
  });

  it("core#111: a code the shortcut asks for with the save tier lasts 60 minutes; it can be approved in minute 11 and is gone in minute 61", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const shortcut = (tier: string, client = "shortcut") => call(env, "POST", "/v1/device-codes", { body: { device_name: "iPhone", client, requested_tier: tier } });
    const t0 = now();
    const a = await shortcut("save");
    const b = await shortcut("save");
    expect(a.json.expires_at).toBe(new Date(t0 + 60 * MINUTE).toISOString());
    advance(10 * MINUTE + 1000);
    const seen = await call(env, "GET", `/v1/device-codes/${a.json.code}/request`, { token: ann.token });
    expect(seen.json).toMatchObject({ client: "shortcut", requested_tier: "save", expires_at: a.json.expires_at });
    expect((await call(env, "GET", `/v1/device-codes/${a.json.code}`, { token: a.json.poll_secret })).json).toEqual({ status: "pending" });
    // Still only what was asked for: it cannot be raised.
    const raised = await call(env, "POST", `/v1/device-codes/${a.json.code}/approve`, { token: ann.token, body: { tier: "read" } });
    expect(`${raised.status} ${raised.json.error?.code}`).toBe("400 bad_request");
    const approved = await call(env, "POST", `/v1/device-codes/${a.json.code}/approve`, { token: ann.token, body: {} });
    expect(`${approved.status} ${approved.json.tier}`).toBe("200 save");
    expect((await call(env, "GET", `/v1/device-codes/${a.json.code}`, { token: a.json.poll_secret })).json.status).toBe("approved");

    // The second code: alive one second before the hour is over, gone one second after.
    advance(50 * MINUTE - 2000);
    expect((await call(env, "GET", `/v1/device-codes/${b.json.code}/request`, { token: ann.token })).status).toBe(200);
    advance(2000);
    for (const r of [
      await call(env, "GET", `/v1/device-codes/${b.json.code}/request`, { token: ann.token }),
      await call(env, "POST", `/v1/device-codes/${b.json.code}/approve`, { token: ann.token, body: {} }),
      await call(env, "POST", `/v1/device-codes/${b.json.code}/deny`, { token: ann.token }),
      await call(env, "GET", `/v1/device-codes/${b.json.code}`, { token: b.json.poll_secret }),
    ]) {
      expect(`${r.status} ${r.json.error?.code}`).toBe("410 gone");
    }
  });

  it("core#111: every other request keeps 10 minutes: the extension asking for save, and the shortcut asking for more than save", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const t0 = now();
    const asks = [
      { client: "extension", requested_tier: "save" },
      { client: "share", requested_tier: "save" },
      { client: "menubar", requested_tier: "save" },
      { client: "shortcut", requested_tier: "read" },
      { client: "shortcut", requested_tier: "manage" },
    ];
    const codes = [];
    for (const body of asks) codes.push(await call(env, "POST", "/v1/device-codes", { body: { device_name: "Other", ...body } }));
    for (const c of codes) expect(c.json.expires_at).toBe(new Date(t0 + 10 * MINUTE).toISOString());
    advance(10 * MINUTE + 1000);
    for (const [i, c] of codes.entries()) {
      const seen = await call(env, "GET", `/v1/device-codes/${c.json.code}/request`, { token: ann.token });
      const approved = await call(env, "POST", `/v1/device-codes/${c.json.code}/approve`, { token: ann.token, body: {} });
      const polled = await call(env, "GET", `/v1/device-codes/${c.json.code}`, { token: c.json.poll_secret });
      expect(`#${i} ${seen.status} ${approved.status} ${polled.status}`).toBe(`#${i} 410 410 410`);
    }
  });

  it("core#111: reading, approving and denying codes are counted together, 30 per account in 10 minutes; the 31st is rate_limited", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const waiting = (await ask(env)).json;
    const toDeny = (await ask(env)).json;
    // One approval (Ann's second manage device), 27 looks (one of them at a code that does not exist), one refused
    // approval, one denial: 30.
    const second = await connectDevice(env, ann, "manage");
    for (let i = 0; i < 26; i++) {
      expect((await call(env, "GET", `/v1/device-codes/${waiting.code}/request`, { token: ann.token })).status).toBe(200);
    }
    expect((await call(env, "GET", "/v1/device-codes/AAA-AAA/request", { token: ann.token })).status).toBe(404);
    expect((await call(env, "POST", `/v1/device-codes/${waiting.code}/approve`, { token: ann.token, body: { tier: "manage" } })).status).toBe(400);
    expect((await call(env, "POST", `/v1/device-codes/${toDeny.code}/deny`, { token: ann.token })).status).toBe(204);

    const seen = await call(env, "GET", `/v1/device-codes/${waiting.code}/request`, { token: ann.token });
    expect(`${seen.status} ${seen.json.error.code}`).toBe("429 rate_limited");
    expect(Number(seen.headers.get("retry-after"))).toBeGreaterThan(0);
    const approve = await call(env, "POST", `/v1/device-codes/${waiting.code}/approve`, { token: ann.token, body: {} });
    const deny = await call(env, "POST", `/v1/device-codes/${waiting.code}/deny`, { token: ann.token });
    expect(`${approve.status} ${approve.json.error.code} ${deny.status} ${deny.json.error.code}`).toBe("429 rate_limited 429 rate_limited");
    // Nothing happened to the code, and no device was made.
    expect((await call(env, "GET", `/v1/device-codes/${waiting.code}`, { token: waiting.poll_secret })).json).toEqual({ status: "pending" });
    expect((await db(env, "SELECT COUNT(*) AS n FROM devices"))[0].n).toBe(3);

    // The count is per account, whichever of its devices asks: another manage device of Ann's is refused too.
    expect((await call(env, "GET", `/v1/device-codes/${waiting.code}/request`, { token: second.token })).status).toBe(429);
    // Another account is not held back; the waiting client's own polling and new codes are not counted here.
    expect((await call(env, "GET", `/v1/device-codes/${waiting.code}/request`, { token: bob.token })).status).toBe(200);
    expect((await ask(env)).status).toBe(201);

    // After the 10 minutes Ann can approve again.
    advance(10 * MINUTE);
    const fresh = (await ask(env)).json;
    expect((await call(env, "POST", `/v1/device-codes/${fresh.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
  });

  it("core#111: a device without the manage tier is refused before it is counted", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    const waiting = (await ask(env)).json;
    for (let i = 0; i < 31; i++) {
      expect((await call(env, "GET", `/v1/device-codes/${waiting.code}/request`, { token: reader.token })).status).toBe(403);
    }
    expect((await call(env, "GET", `/v1/device-codes/${waiting.code}/request`, { token: ann.token })).status).toBe(200);
  });

  it("K2 short codes: a code can be approved only once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const created = await ask(env);
    expect((await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
    expect((await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: {} })).status).toBe(410);
    expect((await db(env, "SELECT id FROM devices")).length).toBe(2);
  });

  it("K2 short codes: the tier may be lowered when approving, never raised", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const a = await ask(env, "read");
    const raised = await call(env, "POST", `/v1/device-codes/${a.json.code}/approve`, { token: ann.token, body: { tier: "manage" } });
    expect(raised.status).toBe(400);
    const lowered = await call(env, "POST", `/v1/device-codes/${a.json.code}/approve`, { token: ann.token, body: { tier: "save", device_name: "Kitchen screen" } });
    expect(lowered.status).toBe(200);
    expect(lowered.json).toMatchObject({ tier: "save", name: "Kitchen screen" });
  });

  it("K2 short codes: a denied code tells the waiting client so, and only a manage device can approve", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    const created = await ask(env);
    expect((await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: reader.token, body: {} })).status).toBe(403);
    expect((await call(env, "POST", `/v1/device-codes/${created.json.code}/deny`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/device-codes/${created.json.code}`, { token: created.json.poll_secret })).json).toEqual({ status: "denied" });
  });

  it("K2 short codes: an approved code not collected yet waits 30 days through the hourly clean-up; the others go after a day", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const waiting = (await ask(env)).json;
    const denied = (await ask(env)).json;
    const ignored = (await ask(env)).json;
    expect((await call(env, "POST", `/v1/device-codes/${waiting.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
    expect((await call(env, "POST", `/v1/device-codes/${denied.code}/deny`, { token: ann.token })).status).toBe(204);
    // A device without a credential that no approved code points at (an approval that stopped half-way).
    await env.DB.prepare("INSERT INTO devices (id, user_id, name, client, tier, created_at) SELECT 'dev_orphan', user_id, 'Orphan', client, tier, created_at FROM devices WHERE credential_hash IS NULL")
      .run();
    const statuses = async () => (await db(env, "SELECT status FROM device_codes ORDER BY status")).map((r: any) => r.status);
    const bare = async () => (await db(env, "SELECT id FROM devices WHERE credential_hash IS NULL")).length;
    expect(await statuses()).toEqual(["approved", "denied", "pending"]);
    expect(await bare()).toBe(2);

    // After a day and a bit: only the approved one and its device are left.
    advance(DAY + 11 * MINUTE);
    await runHourly(env);
    expect(await statuses()).toEqual(["approved"]);
    expect(await bare()).toBe(1);
    expect((await call(env, "GET", `/v1/device-codes/${ignored.code}`, { token: ignored.poll_secret })).status).toBe(410);

    // Day 29: still there, and the client that comes back gets its credential, once.
    advance(28 * DAY);
    await runHourly(env);
    expect(await statuses()).toEqual(["approved"]);
    const got = await call(env, "GET", `/v1/device-codes/${waiting.code}`, { token: waiting.poll_secret });
    expect(got.json.status).toBe("approved");
    expect((await call(env, "GET", "/v1/devices/me", { token: got.json.grant.credential })).status).toBe(200);

    // A second approved code nobody collects: gone after 30 days, with its device.
    const late = (await ask(env)).json;
    expect((await call(env, "POST", `/v1/device-codes/${late.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
    advance(29 * DAY);
    await runHourly(env);
    expect(await statuses()).toEqual(["approved"]);
    expect(await bare()).toBe(1);
    advance(DAY + 11 * MINUTE);
    await runHourly(env);
    expect(await statuses()).toEqual([]);
    expect(await bare()).toBe(0);
    expect((await call(env, "GET", `/v1/device-codes/${late.code}`, { token: late.poll_secret })).status).toBe(410);
  });

  describe("a code of the shortcut that was denied stays (core#113)", () => {
    const askAs = (env: any, client: string, tier = "save") =>
      call(env, "POST", "/v1/device-codes", { body: { device_name: "iPhone", client, requested_tier: tier } });
    const poll = (env: any, c: { code: string; poll_secret: string }) => call(env, "GET", `/v1/device-codes/${c.code}`, { token: c.poll_secret });

    it("K2 short codes: the shortcut's denied code answers denied on day 2, day 31 and day 400, through every hourly clean-up", async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const code = (await askAs(env, "shortcut")).json;
      expect((await call(env, "POST", `/v1/device-codes/${code.code}/deny`, { token: ann.token })).status).toBe(204);
      // Who denied it is not written on the row.
      expect(await db(env, "SELECT status, client, user_id, device_id FROM device_codes")).toEqual([{ status: "denied", client: "shortcut", user_id: null, device_id: null }]);
      // A denied code cannot be approved or read any more.
      expect((await call(env, "POST", `/v1/device-codes/${code.code}/approve`, { token: ann.token, body: {} })).status).toBe(410);
      expect((await call(env, "GET", `/v1/device-codes/${code.code}/request`, { token: ann.token })).status).toBe(410);
      let day = 0;
      for (const target of [2, 31, 400]) {
        advance((target - day) * DAY);
        day = target;
        await runHourly(env);
        const answer = await poll(env, code);
        expect([target, answer.status, answer.json]).toEqual([target, 200, { status: "denied" }]);
      }
      // Still only for the one who holds the poll_secret.
      expect((await call(env, "GET", `/v1/device-codes/${code.code}`, { token: "kp_wrong" })).status).toBe(401);
    });

    it("K2 short codes: the shortcut's denied code still answers denied after the account that denied it is deleted", async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const code = (await askAs(env, "shortcut")).json;
      expect((await call(env, "POST", `/v1/device-codes/${code.code}/deny`, { token: ann.token })).status).toBe(204);
      expect((await call(env, "DELETE", "/v1/account", { token: ann.token, body: { confirm_email: ann.email } })).status).toBe(204);
      expect(await db(env, "SELECT id FROM users")).toEqual([]);
      expect((await poll(env, code)).json).toEqual({ status: "denied" });
      advance(31 * DAY);
      await runHourly(env);
      expect((await poll(env, code)).json).toEqual({ status: "denied" });
    });

    it("K2 short codes: the shortcut's denied code stays whichever tier it asked for, also the short-lived one", async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const code = (await askAs(env, "shortcut", "read")).json;
      expect((await call(env, "POST", `/v1/device-codes/${code.code}/deny`, { token: ann.token })).status).toBe(204);
      advance(400 * DAY);
      await runHourly(env);
      expect((await poll(env, code)).json).toEqual({ status: "denied" });
    });

    it("K2 short codes: another client's denied code answers denied within the day and 410 after it", async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const codes: any[] = [];
      for (const client of ["eink", "extension", "web"]) {
        const asked = await askAs(env, client, "read");
        expect([client, asked.status]).toEqual([client, 201]);
        expect((await call(env, "POST", `/v1/device-codes/${asked.json.code}/deny`, { token: ann.token })).status).toBe(204);
        codes.push(asked.json);
      }
      advance(DAY);
      await runHourly(env);
      for (const c of codes) expect((await poll(env, c)).json).toEqual({ status: "denied" });
      advance(11 * MINUTE);
      await runHourly(env);
      for (const c of codes) expect((await poll(env, c)).status).toBe(410);
      expect(await db(env, "SELECT status FROM device_codes")).toEqual([]);
    });

    it("K2 short codes: the shortcut's other codes go as before: pending and used after a day, approved and not collected after 30", async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const pending = (await askAs(env, "shortcut")).json;
      const used = (await askAs(env, "shortcut")).json;
      const approved = (await askAs(env, "shortcut")).json;
      const denied = (await askAs(env, "shortcut")).json;
      for (const c of [used, approved]) expect((await call(env, "POST", `/v1/device-codes/${c.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
      expect((await poll(env, used)).json.status).toBe("approved");
      expect((await call(env, "POST", `/v1/device-codes/${denied.code}/deny`, { token: ann.token })).status).toBe(204);
      const statuses = async () => (await db(env, "SELECT status FROM device_codes ORDER BY status")).map((r: any) => r.status);
      expect(await statuses()).toEqual(["approved", "denied", "pending", "used"]);

      // The save code lasts 60 minutes; a day after that the pending and the used one are still there, a bit later gone.
      advance(DAY + 60 * MINUTE - MINUTE);
      await runHourly(env);
      expect(await statuses()).toEqual(["approved", "denied", "pending", "used"]);
      advance(2 * MINUTE);
      await runHourly(env);
      expect(await statuses()).toEqual(["approved", "denied"]);
      expect((await poll(env, pending)).status).toBe(410);
      expect((await poll(env, used)).status).toBe(410);

      advance(28 * DAY);
      await runHourly(env);
      expect(await statuses()).toEqual(["approved", "denied"]);
      advance(DAY + 2 * MINUTE);
      await runHourly(env);
      expect(await statuses()).toEqual(["denied"]);
      expect((await poll(env, approved)).status).toBe(410);
      expect((await poll(env, denied)).json).toEqual({ status: "denied" });
    });
  });

  it("K2 short codes: the device that waits is listed on day 2 and can be revoked; the code then answers 410", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const waiting = (await ask(env, "save")).json;
    const approved = await call(env, "POST", `/v1/device-codes/${waiting.code}/approve`, { token: ann.token, body: {} });
    expect(approved.status).toBe(200);
    advance(2 * DAY);
    await runHourly(env);
    const list = await call(env, "GET", "/v1/devices", { token: ann.token });
    expect(list.json.devices.map((d: any) => d.id).sort()).toEqual([ann.deviceId, approved.json.id].sort());
    expect((await call(env, "DELETE", `/v1/devices/${approved.json.id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/device-codes/${waiting.code}`, { token: waiting.poll_secret })).status).toBe(410);
    expect((await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices.map((d: any) => d.id)).toEqual([ann.deviceId]);
  });

  it("K2 short codes: a code left at approving answers the poll as one that still waits until it expires and 410 after, 410 to a second approval, and goes after a day", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const stuck = (await ask(env)).json;
    await env.DB.prepare("UPDATE device_codes SET status = 'approving'").run();
    // A code half-way through its approval answers the poll as one that still waits (core#202).
    expect((await call(env, "GET", `/v1/device-codes/${stuck.code}`, { token: stuck.poll_secret })).json).toEqual({ status: "pending" });
    expect((await call(env, "POST", `/v1/device-codes/${stuck.code}/approve`, { token: ann.token, body: {} })).status).toBe(410);
    // Still there just before the day is over, gone just after: it does not get the 30 days of an approved code.
    advance(DAY);
    await runHourly(env);
    expect(await db(env, "SELECT status FROM device_codes")).toEqual([{ status: "approving" }]);
    // Expired by now, and the row is still there: the poll answers 410, as for a waiting code that expired.
    expect((await call(env, "GET", `/v1/device-codes/${stuck.code}`, { token: stuck.poll_secret })).status).toBe(410);
    advance(11 * MINUTE);
    await runHourly(env);
    expect(await db(env, "SELECT status FROM device_codes")).toEqual([]);
  });

  describe("a poll that arrives while the code is being approved (core#202)", () => {
    // An approval takes the code (`approving`), makes the device, then marks the code approved: three statements,
    // one after the other. These are the two it runs with the code half-way.
    const HALF_WAY = [
      ["before the device is made", /^INSERT INTO devices /],
      ["after the device is made and before the code is marked approved", /^UPDATE device_codes SET status = 'approved'/],
    ] as const;

    for (const [where, statement] of HALF_WAY) {
      it(`core#202: a poll in the middle of the approval, ${where}, is told to keep waiting, not 410; the next poll gets the credential`, async () => {
        const env = makeEnv();
        const ann = await signIn(env);
        const { code, poll_secret } = (await ask(env)).json;
        const poll = () => call(env, "GET", `/v1/device-codes/${code}`, { token: poll_secret });
        // The waiting client asks while the approval is under way: the real approval, held just before that statement.
        const during: unknown[] = [];
        const meanwhile = beforeStatement(env, statement, async () => {
          const [row] = await db(env, "SELECT status FROM device_codes");
          const answer = await poll();
          during.push([row.status, answer.status, answer.json]);
        });
        const approved = await call(meanwhile, "POST", `/v1/device-codes/${code}/approve`, { token: ann.token, body: {} });
        expect(approved.status).toBe(200);
        // It asked once, the code was half-way, and it was answered as a code that still waits.
        expect(during).toEqual([["approving", 200, { status: "pending" }]]);
        // Asking did not disturb the approval: the next poll collects the credential of the device that was made, once.
        const got = await poll();
        expect(got.json.status).toBe("approved");
        expect(got.json.grant.device.id).toBe(approved.json.id);
        expect((await call(env, "GET", "/v1/devices/me", { token: got.json.grant.credential })).status).toBe(200);
        expect((await poll()).status).toBe(410);
        expect(await db(env, "SELECT status FROM device_codes")).toEqual([{ status: "used" }]);
      });
    }

    it("core#202: a code half-way answers as a waiting code does, no longer than one: only with the poll_secret, and 410 once it has expired", async () => {
      const env = makeEnv();
      const waiting = (await ask(env)).json;
      const poll = (token = waiting.poll_secret) => call(env, "GET", `/v1/device-codes/${waiting.code}`, { token });
      await env.DB.prepare("UPDATE device_codes SET status = 'approving'").run();
      expect((await poll("kp_wrong")).status).toBe(401);
      // One second before the code expires it still waits; from the moment it expires it is gone.
      advance(10 * MINUTE - 1000);
      expect((await poll()).json).toEqual({ status: "pending" });
      advance(1000);
      const late = await poll();
      expect(`${late.status} ${late.json.error?.code}`).toBe("410 gone");
      // Asking wrote nothing on the row.
      expect(await db(env, "SELECT status, user_id, device_id FROM device_codes")).toEqual([{ status: "approving", user_id: null, device_id: null }]);
    });
  });
});

describe("K3 devices", () => {
  it("K3 devices: rename and change of tier take effect at once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    expect((await call(env, "GET", "/v1/status", { token: reader.token })).status).toBe(200);
    const patched = await call(env, "PATCH", `/v1/devices/${reader.deviceId}`, { token: ann.token, body: { name: "Phone", tier: "save" } });
    expect(patched.json).toMatchObject({ name: "Phone", tier: "save" });
    expect((await call(env, "GET", "/v1/status", { token: reader.token })).status).toBe(403);
    const list = await call(env, "GET", "/v1/devices", { token: ann.token });
    expect(list.json.devices.map((d: any) => d.name).sort()).toEqual(["Phone", "Test browser"]);
    expect(list.json.devices.find((d: any) => d.id === ann.deviceId).this_device).toBe(true);
  });

  it("K3 devices: revoking takes effect at once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    expect((await call(env, "DELETE", `/v1/devices/${reader.deviceId}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", "/v1/devices/me", { token: reader.token })).status).toBe(401);
    expect((await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices).toHaveLength(1);
  });

  it("K3 devices: the last manage device cannot be lowered or revoked; signing out is always allowed", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await connectDevice(env, ann, "read");
    for (const r of [
      await call(env, "PATCH", `/v1/devices/${ann.deviceId}`, { token: ann.token, body: { tier: "read" } }),
      await call(env, "DELETE", `/v1/devices/${ann.deviceId}`, { token: ann.token }),
    ]) {
      expect(r.status).toBe(409);
      expect(r.json.error.code).toBe("last_manager");
    }
    // With a second manage device, the first one may go.
    const code = await loginCode(env, ann.email);
    const second = await call(env, "POST", "/v1/auth/sessions", { body: { email: ann.email, code, device_name: "Second", client: "phone", timezone: TZ } });
    expect((await call(env, "DELETE", "/v1/devices/me", { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).status).toBe(401);
    // Now `second` is the last manage device: it cannot be revoked from the list, but it can sign out,
    // and the user gets back in by email.
    expect((await call(env, "DELETE", `/v1/devices/${second.json.device.id}`, { token: second.json.credential })).status).toBe(409);
    expect((await call(env, "DELETE", "/v1/devices/me", { token: second.json.credential })).status).toBe(204);
    expect((await call(env, "GET", "/v1/devices/me", { token: second.json.credential })).status).toBe(401);
    const again = await call(env, "POST", "/v1/auth/sessions", { body: { email: ann.email, code: await loginCode(env, ann.email), device_name: "Back again", client: "web", timezone: TZ } });
    expect(again.json.device.tier).toBe("manage");
    expect(again.json.user.id).toBe(ann.userId);
  });

  // An approved manage code nobody collected leaves a device without a credential: it cannot act, so it is not a
  // manager. Without `credential_hash IS NOT NULL` in liveManageDevices these end in 200 and 204.
  it("K3 devices: a manage device nobody collected does not count as a manager, on the same day", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const waiting = (await ask(env, "manage")).json;
    expect((await call(env, "POST", `/v1/device-codes/${waiting.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
    const lowered = await call(env, "PATCH", `/v1/devices/${ann.deviceId}`, { token: ann.token, body: { tier: "read" } });
    expect(`${lowered.status} ${lowered.json?.error?.code}`).toBe("409 last_manager");
  });

  it("K3 devices: nor on day 2, after the clean-up; once collected it counts", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const waiting = (await ask(env, "manage")).json;
    expect((await call(env, "POST", `/v1/device-codes/${waiting.code}/approve`, { token: ann.token, body: {} })).status).toBe(200);
    advance(2 * DAY);
    await runHourly(env);
    const revoked = await call(env, "DELETE", `/v1/devices/${ann.deviceId}`, { token: ann.token });
    expect(`${revoked.status} ${revoked.json?.error?.code}`).toBe("409 last_manager");
    // The client comes for its credential: now there are two managers and the first may go.
    const got = await call(env, "GET", `/v1/device-codes/${waiting.code}`, { token: waiting.poll_secret });
    expect(got.json.status).toBe("approved");
    expect((await call(env, "DELETE", `/v1/devices/${ann.deviceId}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", "/v1/devices/me", { token: got.json.grant.credential })).status).toBe(200);
  });

  it("K3 devices: a device idle for 90 days stops working; a device in use keeps working", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    for (let i = 0; i < 4; i++) {
      advance(40 * DAY);
      expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).status).toBe(200);
    }
    // The reader was not used for 160 days.
    expect((await call(env, "GET", "/v1/devices/me", { token: reader.token })).status).toBe(401);
    const list = await call(env, "GET", "/v1/devices", { token: ann.token });
    expect(list.json.devices.map((d: any) => d.id)).toEqual([ann.deviceId]);
    expect(list.json.devices[0].last_used_at).not.toBeNull();
  });
});

// QA #98 (permission copy): the Devices page may say that a manager can change a device's permission after it
// is connected. That is a different operation from approving a code, and the core's policy is unchanged:
//   - approving a code: the permission may be lowered, never raised above what the client asked for (B10);
//   - afterwards: a manager device may set any permission on any other device, except that the last manager
//     cannot be lowered or revoked;
//   - a device that is not a manager can do none of this.
// These are server fixtures with throw-away devices; no real account and no production state.
describe("QA #98: who may set a device's permission, and when", () => {
  const RANK = { save: 0, read: 1, manage: 2 } as const;
  const TIERS = ["save", "read", "manage"] as const;

  it("approving a code: equal or lower than requested is accepted, above it is refused, and a refusal leaves the code to be approved", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    for (const requested of TIERS) {
      for (const given of TIERS) {
        const created = await ask(env, requested);
        const r = await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: { tier: given } });
        expect(`${requested}→${given} ${r.status}`).toBe(`${requested}→${given} ${RANK[given] <= RANK[requested] ? 200 : 400}`);
        if (r.status === 200) {
          expect(r.json.tier).toBe(given);
        } else {
          // Refused above the request: nothing was created, and the same code can still be approved, at the requested tier.
          expect(r.json.error.code).toBe("bad_request");
          const again = await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: {} });
          expect(again.status).toBe(200);
          expect(again.json.tier).toBe(requested);
        }
      }
    }
    // Without a tier in the request, the requested one is given.
    const plain = await ask(env, "read");
    expect((await call(env, "POST", `/v1/device-codes/${plain.json.code}/approve`, { token: ann.token, body: {} })).json.tier).toBe("read");
  });

  it("afterwards a manager device may set any permission on another device, in either direction, and it takes effect at once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read"); // it asked for read, and was approved as read
    expect((await call(env, "GET", "/v1/devices", { token: reader.token })).status).toBe(403);
    for (const tier of ["manage", "save", "read", "manage"] as const) {
      const r = await call(env, "PATCH", `/v1/devices/${reader.deviceId}`, { token: ann.token, body: { tier } });
      expect(`${tier} ${r.status} ${r.json.tier}`).toBe(`${tier} 200 ${tier}`);
      // What the device may do follows the new tier on its very next request.
      expect((await call(env, "GET", "/v1/devices", { token: reader.token })).status).toBe(tier === "manage" ? 200 : 403);
    }
  });

  it("a device that only saves or only reads cannot change, revoke, list or approve anything, and nothing changes", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const target = await connectDevice(env, ann, "read");
    for (const tier of ["save", "read"] as const) {
      const weak = await connectDevice(env, ann, tier);
      const waiting = await ask(env, "read");
      const attempts = [
        await call(env, "PATCH", `/v1/devices/${target.deviceId}`, { token: weak.token, body: { tier: "manage" } }),
        await call(env, "PATCH", `/v1/devices/${weak.deviceId}`, { token: weak.token, body: { tier: "manage" } }),
        await call(env, "DELETE", `/v1/devices/${target.deviceId}`, { token: weak.token }),
        await call(env, "GET", "/v1/devices", { token: weak.token }),
        await call(env, "GET", `/v1/device-codes/${waiting.json.code}/request`, { token: weak.token }),
        await call(env, "POST", `/v1/device-codes/${waiting.json.code}/approve`, { token: weak.token, body: {} }),
        await call(env, "POST", `/v1/device-codes/${waiting.json.code}/deny`, { token: weak.token }),
      ];
      for (const [i, r] of attempts.entries()) {
        expect(`${tier} #${i} ${r.status} ${r.json?.error?.code}`).toBe(`${tier} #${i} 403 forbidden`);
      }
      // Still pending, still the same tier, still alive.
      expect((await call(env, "GET", `/v1/device-codes/${waiting.json.code}/request`, { token: ann.token })).json.requested_tier).toBe("read");
      const list = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
      expect(list.find((d: any) => d.id === target.deviceId).tier).toBe("read");
      expect(list.find((d: any) => d.id === weak.deviceId).tier).toBe(tier);
    }
  });

  it("the last manager cannot be lowered or revoked, even by itself; with two, one may be lowered and then the other is the last", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const second = await connectDevice(env, ann, "manage");
    // Two managers: lowering the second is fine.
    expect((await call(env, "PATCH", `/v1/devices/${second.deviceId}`, { token: ann.token, body: { tier: "read" } })).status).toBe(200);
    // Now `ann` is the last one: neither it nor anyone else may lower or revoke it.
    for (const token of [ann.token, second.token]) {
      const lower = await call(env, "PATCH", `/v1/devices/${ann.deviceId}`, { token, body: { tier: "read" } });
      // The lowered second device is not a manager any more: the refusal is its tier; ann's is the last-manager rule.
      expect(`${token === ann.token ? "ann" : "second"} ${lower.status} ${lower.json.error.code}`).toBe(token === ann.token ? "ann 409 last_manager" : "second 403 forbidden");
    }
    const revoke = await call(env, "DELETE", `/v1/devices/${ann.deviceId}`, { token: ann.token });
    expect(`${revoke.status} ${revoke.json.error.code}`).toBe("409 last_manager");
    // Raising the second one back makes it possible again to lower the first.
    expect((await call(env, "PATCH", `/v1/devices/${second.deviceId}`, { token: ann.token, body: { tier: "manage" } })).status).toBe(200);
    expect((await call(env, "PATCH", `/v1/devices/${ann.deviceId}`, { token: second.token, body: { tier: "read" } })).status).toBe(200);
  });
});
