// K27 (internal-qa#105 F06/U01a): the status says whether the account has ever saved anything. The first-run layer of a
// reading client goes by it, so it has to hold whatever happens to the items afterwards and whatever the month is.
import { describe, expect, it } from "vitest";
import { advance, DAY } from "../src/clock";
import { runHourly } from "../src/cron";
import { call, db, idem, makeEnv, saveText, signIn } from "./helpers";

const status = async (env: any, token: string) => (await call(env, "GET", "/v1/status", { token })).json;
const calendar = async (env: any, token: string, month = "") => (await call(env, "GET", `/v1/calendar${month ? `?month=${month}` : ""}`, { token })).json;

describe("K27 ever saved", () => {
  it("K27 ever saved: false for an account that has saved nothing, true from its first save on", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect((await status(env, ann.token)).ever_saved).toBe(false);
    await saveText(env, ann.token, "The first thing.");
    const s = await status(env, ann.token);
    expect(s.ever_saved).toBe(true);
    expect(s.saved_today).toBe(1);
  });

  it("K27 ever saved: a save the core swallows as a repeat does not make a second one, and the first one already counted", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const link = { kind: "link", url: "https://example.com/once" };
    expect((await call(env, "POST", "/v1/items", { token: ann.token, body: link, idem: idem() })).json.status).toBe("saved");
    expect((await call(env, "POST", "/v1/items", { token: ann.token, body: link, idem: idem() })).json.status).toBe("duplicate");
    const s = await status(env, ann.token);
    expect(s.ever_saved).toBe(true);
    expect(s.saved_today).toBe(1);
  });

  it("K27 ever saved: deleting the only item does not take it back: the first save was made", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "Saved, then deleted.");
    expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items).toEqual([]);
    expect((await status(env, ann.token)).ever_saved).toBe(true);
  });

  it("K27 ever saved: an item that expired and was cleaned away does not take it back either", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await saveText(env, ann.token, "Never decided on.");
    advance(31 * DAY);
    await runHourly(env);
    expect((await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items).toEqual([]);
    const s = await status(env, ann.token);
    expect(s.saved_today).toBe(0);
    expect(s.ever_saved).toBe(true);
  });

  // Project's three accounts (internal-qa#105, 7374730112). A and B read the same from the calendar; only this tells them apart.
  it("K27 ever saved: it does not go by the month — an account made last month that never saved is false, one that saved last month is true", async () => {
    const env = makeEnv();
    // A: made on 30 November, opens for the first time in December, has saved nothing.
    const a = await signIn(env, "a@example.com");
    // B: made in November, saved in November, nothing in December.
    const b = await signIn(env, "b@example.com");
    await saveText(env, b.token, "Saved in November.");
    advance(9 * DAY); // 3 December
    // C: made in December, has saved nothing.
    const c = await signIn(env, "c@example.com");

    const [calA, calB, calC] = [await calendar(env, a.token), await calendar(env, b.token), await calendar(env, c.token)];
    expect(calA.month).toBe("2026-12");
    // What the calendar says of A and of B this month is the same: an earlier month to turn to, and no save this month.
    expect({ previous_month: calA.previous_month, saved: calA.counts.saved }).toEqual({ previous_month: "2026-11", saved: 0 });
    expect({ previous_month: calB.previous_month, saved: calB.counts.saved }).toEqual({ previous_month: "2026-11", saved: 0 });
    expect({ previous_month: calC.previous_month, saved: calC.counts.saved }).toEqual({ previous_month: null, saved: 0 });
    expect((await status(env, a.token)).saved_today).toBe(0);
    expect((await status(env, b.token)).saved_today).toBe(0);

    expect((await status(env, a.token)).ever_saved).toBe(false);
    expect((await status(env, b.token)).ever_saved).toBe(true);
    expect((await status(env, c.token)).ever_saved).toBe(false);
  });

  it("K27 ever saved: it is this user's own — another user's saves do not count, and a note alone is not a save", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    await saveText(env, bob.token, "Bob's.");
    expect((await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "A note", body: "Written, not saved." }, idem: idem() })).status).toBe(201);
    // Ann has a row for the day (the note), and no save in it.
    expect((await db(env, "SELECT SUM(saved) AS saved, SUM(notes) AS notes FROM daily_counts WHERE user_id = ?", ann.userId))[0]).toEqual({ saved: 0, notes: 1 });
    expect((await status(env, ann.token)).ever_saved).toBe(false);
    expect((await status(env, bob.token)).ever_saved).toBe(true);
  });
});
