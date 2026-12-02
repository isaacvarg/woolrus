import type { Db } from "@woolrus/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { getPublicSettings, getSettings, setSecret, updateSettings } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const address = {
  name: "Shipping Dept",
  phone: "555-123-4567",
  address1: "1 Warehouse Way",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US" as const,
};

const nonAdmins = [["PICKER"], ["PACKER"], ["QA"], ["SHIPPER"]] as const;

describe("settings service", () => {
  it("creates the settings row with defaults on first read", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    expect(await db.settings.count()).toBe(0);

    expect(await getSettings(db, admin)).toEqual({
      shipFromAddress: null,
      wooStoreUrl: null,
      lumexiaBaseUrl: null,
      emailFrom: null,
      syncIntervalMinutes: 5,
      stationIdleLockMinutes: 10,
      claimExpiryMinutes: 30,
      pickBatchMaxOrders: 10,
      pickBatchSuggestionCount: 3,
      pickBatchMaxWeightOz: 3200,
      pickGroupCatchAllName: null,
      pickGroupsAllowMultiple: false,
      stageSlaMinutes: {},
      weightDisplay: "LB_OZ",
      boxDimensionsShown: "INSIDE",
      piiRetentionDays: null,
      qaMustDifferFromPacker: false,
      qaQueueOrder: "OLDEST_FIRST",
      readyQueueOrder: "OLDEST_FIRST",
      labelCostConfirmRatio: 2,
      labelCostConfirmFreeCents: 1500,
      wooTrackingEnabled: false,
      rateLabMaxCombinations: 250,
      packCheckOverMax: "WARN",
      packCheckUnderMin: "WARN",
      packCheckWeightOff: "WARN",
      packCheckWeightStale: "WARN",
      packCheckNoFit: "WARN",
      packCheckBoxNotScanned: "OFF",
      packCheckCustomDimensions: "WARN",
      packCheckWeightOffPercent: 25,
      qaBoxConfirm: "WHEN_TRIPPED",
      freightNoteMode: "ASK",
      freightRequirePlacards: false,
      freightPrintTogether: true,
      activityVisibility: {},
      secrets: {
        wooConsumerKey: { configured: false },
        wooConsumerSecret: { configured: false },
        wooWebhookSecret: { configured: false },
        lumexiaApiKey: { configured: false },
        resendApiKey: { configured: false },
      },
    });
    expect(await db.settings.count()).toBe(1);
  });

  it("changes only the patched fields and audits them with before and after", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await getSettings(db, admin);

    const updated = await updateSettings(db, admin, {
      shipFromAddress: address,
      syncIntervalMinutes: 15,
      weightDisplay: "LB_OZ", // unchanged: not audited
    });

    expect(updated).toMatchObject({
      shipFromAddress: address,
      syncIntervalMinutes: 15,
      stationIdleLockMinutes: 10,
      weightDisplay: "LB_OZ",
    });
    const audit = await db.auditEvent.findMany({ where: { entityType: "Settings" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: admin.userId, action: "update" });
    // Exactly the changed fields: the unchanged weightDisplay must not appear.
    expect(audit[0]?.before).toEqual({ shipFromAddress: null, syncIntervalMinutes: 5 });
    expect(audit[0]?.after).toEqual({ shipFromAddress: address, syncIntervalMinutes: 15 });
  });

  it("saves and clears the email sender, audited like any setting", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const from = "Woolrus <no-reply@example.com>";
    expect((await updateSettings(db, admin, { emailFrom: from })).emailFrom).toBe(from);
    expect((await updateSettings(db, admin, { emailFrom: null })).emailFrom).toBeNull();

    const audit = await db.auditEvent.findMany({
      where: { entityType: "Settings" },
      orderBy: { id: "asc" },
    });
    expect(audit.map((a) => [a.before, a.after])).toEqual([
      [{ emailFrom: null }, { emailFrom: from }],
      [{ emailFrom: from }, { emailFrom: null }],
    ]);
  });

  it("leaves every field a patch omits as it was, not back at its default", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const earlier = await updateSettings(db, admin, {
      shipFromAddress: address,
      wooStoreUrl: "https://shop.example.com",
      lumexiaBaseUrl: "https://lumexia.example.com",
      stationIdleLockMinutes: 20,
      claimExpiryMinutes: 45,
      pickBatchMaxOrders: 6,
      pickBatchSuggestionCount: 5,
      pickBatchMaxWeightOz: 960,
      stageSlaMinutes: { QA: 30 },
      weightDisplay: "LB_DECIMAL",
      piiRetentionDays: 90,
      qaMustDifferFromPacker: true,
    });

    const updated = await updateSettings(db, admin, { syncIntervalMinutes: 15 });

    const { clearedSecrets, ...settings } = earlier;
    const expected = { ...settings, syncIntervalMinutes: 15 };
    expect(updated).toEqual({ ...expected, clearedSecrets });
    expect(await getSettings(db, admin)).toEqual(expected);
  });

  it("writes no audit event when nothing changes", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await updateSettings(db, admin, {});
    await updateSettings(db, admin, { syncIntervalMinutes: 5 });
    expect(await db.auditEvent.count()).toBe(0);
  });

  it("clears nullable fields with null", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await updateSettings(db, admin, {
      wooStoreUrl: "https://shop.example.com",
      piiRetentionDays: 90,
    });
    const cleared = await updateSettings(db, admin, { wooStoreUrl: null, piiRetentionDays: null });
    expect(cleared).toMatchObject({ wooStoreUrl: null, piiRetentionDays: null });
  });

  it("treats stored JSON that no longer fits the contract as unset", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await db.settings.create({
      data: { id: 1, shipFromAddress: { street: "old shape" }, stageSlaMinutes: { PENDING: "x" } },
    });
    expect(await getSettings(db, admin)).toMatchObject({
      shipFromAddress: null,
      stageSlaMinutes: {},
    });
  });

  it("gives every role the public settings", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await updateSettings(db, admin, { weightDisplay: "LB_DECIMAL", stageSlaMinutes: { QA: 30 } });

    for (const roles of [["ADMIN"], ...nonAdmins] as const) {
      const actor = await createActor(db, roles);
      expect(await getPublicSettings(db, actor)).toEqual({
        weightDisplay: "LB_DECIMAL",
        boxDimensionsShown: "INSIDE",
        stationIdleLockMinutes: 10,
        claimExpiryMinutes: 30,
        pickBatchMaxOrders: 10,
        stageSlaMinutes: { QA: 30 },
        packCheckOverMax: "WARN",
        packCheckUnderMin: "WARN",
        packCheckWeightOff: "WARN",
        packCheckWeightStale: "WARN",
        packCheckNoFit: "WARN",
        packCheckBoxNotScanned: "OFF",
        packCheckCustomDimensions: "WARN",
        packCheckWeightOffPercent: 25,
        qaBoxConfirm: "WHEN_TRIPPED",
      });
    }
  });

  it("lets only an admin change the Rate Lab cap, audited (SPEC-rate-lab)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const lab = await createActor(db, ["SHIPPER", "RATE_LAB"]);
    await expect(updateSettings(db, lab, { rateLabMaxCombinations: 10 })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    const updated = await updateSettings(db, admin, { rateLabMaxCombinations: 10 });
    expect(updated.rateLabMaxCombinations).toBe(10);
    expect((await db.settings.findFirstOrThrow()).rateLabMaxCombinations).toBe(10);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({ rateLabMaxCombinations: 250 });
    expect(audit.after).toEqual({ rateLabMaxCombinations: 10 });
  });

  it("lets only an admin change activity visibility, audited (SPEC-order-activity)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const qa = await createActor(db, ["QA"]);
    const patch = { activityVisibility: { PACKER: { people: false } } };
    await expect(updateSettings(db, qa, patch)).rejects.toMatchObject({ kind: "FORBIDDEN" });

    const updated = await updateSettings(db, admin, patch);
    expect(updated.activityVisibility).toEqual({ PACKER: { people: false } });
    expect((await getSettings(db, admin)).activityVisibility).toEqual({
      PACKER: { people: false },
    });
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({ activityVisibility: {} });
    expect(audit.after).toEqual({ activityVisibility: { PACKER: { people: false } } });
  });

  it("lets only an admin change the freight switches, audited (SPEC-freight)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const patch = {
      freightNoteMode: "AUTO",
      freightRequirePlacards: true,
      freightPrintTogether: false,
    } as const;
    for (const roles of [["SCHEDULER"], ["QA"]] as const) {
      const other = await createActor(db, roles);
      await expect(updateSettings(db, other, patch)).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(getSettings(db, other)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }

    expect(await updateSettings(db, admin, patch)).toMatchObject(patch);
    expect(await getSettings(db, admin)).toMatchObject(patch);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({
      freightNoteMode: "ASK",
      freightRequirePlacards: false,
      freightPrintTogether: true,
    });
    expect(audit.after).toEqual(patch);
  });

  it("lets only an admin change the QA and Ready queue orders, audited (#277)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const patch = { qaQueueOrder: "NEWEST_FIRST", readyQueueOrder: "NEWEST_FIRST" } as const;
    const qa = await createActor(db, ["QA", "SHIPPER"]);
    await expect(updateSettings(db, qa, patch)).rejects.toMatchObject({ kind: "FORBIDDEN" });

    expect(await updateSettings(db, admin, patch)).toMatchObject(patch);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({ qaQueueOrder: "OLDEST_FIRST", readyQueueOrder: "OLDEST_FIRST" });
    expect(audit.after).toEqual(patch);
  });

  it("lets an admin show the boxes' outside dimensions, and every user read it", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const qa = await createActor(db, ["QA"]);
    const patch = { boxDimensionsShown: "OUTSIDE" } as const;
    await expect(updateSettings(db, qa, patch)).rejects.toMatchObject({ kind: "FORBIDDEN" });

    expect(await updateSettings(db, admin, patch)).toMatchObject(patch);
    expect(await getPublicSettings(db, qa)).toMatchObject(patch);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({ boxDimensionsShown: "INSIDE" });
  });

  it("reads stored activity visibility that no longer fits as unset", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await getSettings(db, admin);
    await db.settings.update({ where: { id: 1 }, data: { activityVisibility: { PACKER: "off" } } });
    expect((await getSettings(db, admin)).activityVisibility).toEqual({});
  });

  it("saves the packing checks with an audit before/after (SPEC-packing A1, criterion 26)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const updated = await updateSettings(db, admin, {
      packCheckNoFit: "OFF",
      packCheckWeightOffPercent: 10,
      qaBoxConfirm: "ALWAYS",
    });
    expect(updated).toMatchObject({
      packCheckNoFit: "OFF",
      packCheckWeightOffPercent: 10,
      qaBoxConfirm: "ALWAYS",
    });
    expect(await getPublicSettings(db, admin)).toMatchObject({
      packCheckNoFit: "OFF",
      packCheckWeightOffPercent: 10,
      qaBoxConfirm: "ALWAYS",
    });
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({
      packCheckNoFit: "WARN",
      packCheckWeightOffPercent: 25,
      qaBoxConfirm: "WHEN_TRIPPED",
    });
    expect(audit.after).toEqual({
      packCheckNoFit: "OFF",
      packCheckWeightOffPercent: 10,
      qaBoxConfirm: "ALWAYS",
    });
  });

  it("refuses over max off and a threshold outside 5–100 in the database too", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await getSettings(db, admin);
    await expect(db.$executeRaw`UPDATE settings SET pack_check_over_max = 'OFF'`).rejects.toThrow(
      /settings_pack_check_over_max_not_off/,
    );
    for (const percent of [4, 101]) {
      await expect(
        db.$executeRaw`UPDATE settings SET pack_check_weight_off_percent = ${percent}`,
      ).rejects.toThrow(/settings_pack_check_weight_off_percent_range/);
    }
    expect(await getSettings(db, admin)).toMatchObject({
      packCheckOverMax: "WARN",
      packCheckUnderMin: "WARN",
      packCheckWeightOffPercent: 25,
    });
  });

  it("lets only an admin change how many batches are suggested, 1–10 in the database too (SPEC-picking A1)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    await expect(updateSettings(db, picker, { pickBatchSuggestionCount: 5 })).rejects.toMatchObject(
      { kind: "FORBIDDEN" },
    );

    const updated = await updateSettings(db, admin, { pickBatchSuggestionCount: 5 });
    expect(updated.pickBatchSuggestionCount).toBe(5);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({ pickBatchSuggestionCount: 3 });
    expect(audit.after).toEqual({ pickBatchSuggestionCount: 5 });

    for (const count of [0, 11]) {
      await expect(
        db.$executeRaw`UPDATE settings SET pick_batch_suggestion_count = ${count}`,
      ).rejects.toThrow(/settings_pick_batch_suggestion_count_range/);
    }
    // Only the server reads it.
    expect(await getPublicSettings(db, picker)).not.toHaveProperty("pickBatchSuggestionCount");
  });

  it("keeps a cart weight limit of 200 lb by default, admin only, 16–8000 oz or off in the database too (SPEC-picking A1)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    expect((await getSettings(db, admin)).pickBatchMaxWeightOz).toBe(3200);
    await expect(updateSettings(db, picker, { pickBatchMaxWeightOz: 800 })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });

    expect(
      (await updateSettings(db, admin, { pickBatchMaxWeightOz: 800 })).pickBatchMaxWeightOz,
    ).toBe(800);
    expect(
      (await updateSettings(db, admin, { pickBatchMaxWeightOz: null })).pickBatchMaxWeightOz,
    ).toBe(null);

    for (const limit of [15, 8001]) {
      await expect(
        db.$executeRaw`UPDATE settings SET pick_batch_max_weight_oz = ${limit}`,
      ).rejects.toThrow(/settings_pick_batch_max_weight_oz_range/);
    }
    expect(await getPublicSettings(db, picker)).not.toHaveProperty("pickBatchMaxWeightOz");
  });

  it.each(nonAdmins)("forbids %s from changing the packing checks", async (role) => {
    const actor = await createActor(db, [role]);
    await expect(updateSettings(db, actor, { packCheckNoFit: "OFF" })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    expect(await db.auditEvent.count()).toBe(0);
  });

  it.each(nonAdmins)("forbids %s from reading or updating admin settings", async (role) => {
    const actor = await createActor(db, [role]);
    await expect(getSettings(db, actor)).rejects.toMatchObject({
      kind: "FORBIDDEN",
      messageKey: "errors.forbidden",
    });
    await expect(updateSettings(db, actor, { syncIntervalMinutes: 30 })).rejects.toMatchObject({
      kind: "FORBIDDEN",
      messageKey: "errors.forbidden",
    });
    expect(await db.auditEvent.count()).toBe(0);
  });
});

// Changing where an integration points must not send its saved keys to the new place
// (SPEC-store-sync "Settings follow-up", SC 11).
describe("integration URL origin changes", () => {
  beforeEach(() => {
    vi.stubEnv("SETTINGS_ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
  });
  afterEach(() => vi.unstubAllEnvs());

  const wooSecrets = ["wooConsumerKey", "wooConsumerSecret", "wooWebhookSecret"] as const;

  async function withWooSecrets(url: string | null) {
    const admin = await createActor(db, ["ADMIN"]);
    if (url) await updateSettings(db, admin, { wooStoreUrl: url });
    for (const name of [...wooSecrets, "lumexiaApiKey", "resendApiKey"] as const) {
      await setSecret(db, admin, { name, value: `value-of-${name}` });
    }
    return admin;
  }

  /** One transaction's audit rows share a timestamp, so they come back in secret-name order. */
  const clearAudits = async () =>
    (await db.auditEvent.findMany({ where: { action: "secret.clear" } })).sort((a, b) =>
      JSON.stringify(a.after).localeCompare(JSON.stringify(b.after)),
    );

  it.each([
    ["host", "https://other.example.com"],
    ["scheme", "http://shop.localhost"],
    ["port", "https://shop.example.com:8443"],
  ])("a %s change clears the WooCommerce secrets, audited", async (_what, next) => {
    const start = next.startsWith("http:") ? "https://shop.localhost" : "https://shop.example.com";
    const admin = await withWooSecrets(start);

    const result = await updateSettings(db, admin, { wooStoreUrl: next });

    expect(result.clearedSecrets).toEqual([...wooSecrets]);
    expect(result.wooStoreUrl).toBe(next);
    for (const name of wooSecrets) expect(result.secrets[name]).toEqual({ configured: false });
    // Other integrations keep theirs.
    expect(result.secrets.lumexiaApiKey).toEqual({ configured: true });
    expect(result.secrets.resendApiKey).toEqual({ configured: true });
    const audits = await clearAudits();
    expect(audits.map((a) => a.after)).toEqual(
      wooSecrets.map((secret) => ({ secret, reason: "urlChanged" })),
    );
    expect(audits.every((a) => a.actorId === admin.userId)).toBe(true);
  });

  it("a path-only change keeps the secrets", async () => {
    const admin = await withWooSecrets("https://shop.example.com");
    const result = await updateSettings(db, admin, {
      wooStoreUrl: "https://shop.example.com/store",
    });
    expect(result.clearedSecrets).toEqual([]);
    for (const name of wooSecrets) expect(result.secrets[name]).toEqual({ configured: true });
    expect(await clearAudits()).toHaveLength(0);
  });

  it("keeps secrets saved before the first URL, and clears them when the URL is removed", async () => {
    const admin = await withWooSecrets(null);
    const first = await updateSettings(db, admin, { wooStoreUrl: "https://shop.example.com" });
    expect(first.clearedSecrets).toEqual([]);
    expect(first.secrets.wooConsumerKey).toEqual({ configured: true });

    const removed = await updateSettings(db, admin, { wooStoreUrl: null });
    expect(removed.clearedSecrets).toEqual([...wooSecrets]);
    expect(removed.secrets.wooConsumerKey).toEqual({ configured: false });
  });

  it("reports nothing cleared when no secret was set", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await updateSettings(db, admin, { wooStoreUrl: "https://shop.example.com" });
    const result = await updateSettings(db, admin, { wooStoreUrl: "https://other.example.com" });
    expect(result.clearedSecrets).toEqual([]);
    expect(await clearAudits()).toHaveLength(0);
  });

  it("does the same for Lumexia, leaving WooCommerce alone", async () => {
    const admin = await withWooSecrets("https://shop.example.com");
    await updateSettings(db, admin, { lumexiaBaseUrl: "https://lumexia.example.com/api" });

    const path = await updateSettings(db, admin, {
      lumexiaBaseUrl: "https://lumexia.example.com/v2",
    });
    expect(path.clearedSecrets).toEqual([]);

    const host = await updateSettings(db, admin, { lumexiaBaseUrl: "https://lx.example.net" });
    expect(host.clearedSecrets).toEqual(["lumexiaApiKey"]);
    expect(host.secrets.lumexiaApiKey).toEqual({ configured: false });
    expect(host.secrets.wooConsumerKey).toEqual({ configured: true });
    expect((await clearAudits()).map((a) => a.after)).toEqual([
      { secret: "lumexiaApiKey", reason: "urlChanged" },
    ]);
  });
});

describe("tracking switch (SPEC-shipping success criterion 5)", () => {
  it("is refused while the store lacks the AST route, and nothing changes", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const store = new FakeStoreAdapter();
    store.setShipmentTrackingPlugin(false);
    await expect(
      updateSettings(db, admin, { wooTrackingEnabled: true }, async () => store),
    ).rejects.toMatchObject({ message: "errors.settings.trackingPluginMissing" });
    expect((await getSettings(db, admin)).wooTrackingEnabled).toBe(false);
    expect(await db.auditEvent.count({ where: { entityType: "Settings" } })).toBe(0);
  });

  it("is refused when no store is configured", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await expect(
      updateSettings(db, admin, { wooTrackingEnabled: true }, async () => null),
    ).rejects.toMatchObject({ message: "errors.settings.trackingPluginMissing" });
  });

  it("is allowed once the store has the route, and audited", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const updated = await updateSettings(
      db,
      admin,
      { wooTrackingEnabled: true },
      async () => new FakeStoreAdapter(),
    );
    expect(updated.wooTrackingEnabled).toBe(true);
    const audit = await db.auditEvent.findMany({ where: { entityType: "Settings" } });
    expect(audit.map((a) => [a.before, a.after])).toEqual([
      [{ wooTrackingEnabled: false }, { wooTrackingEnabled: true }],
    ]);
  });

  it("switches off without asking the store", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await updateSettings(
      db,
      admin,
      { wooTrackingEnabled: true },
      async () => new FakeStoreAdapter(),
    );
    const connect = vi.fn(async () => null);
    const updated = await updateSettings(db, admin, { wooTrackingEnabled: false }, connect);
    expect(updated.wooTrackingEnabled).toBe(false);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(nonAdmins)("is forbidden for %s, before touching the store", async (role) => {
    const actor = await createActor(db, [role]);
    const connect = vi.fn(async () => new FakeStoreAdapter());
    await expect(
      updateSettings(db, actor, { wooTrackingEnabled: true }, connect),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(connect).not.toHaveBeenCalled();
  });
});
