import { z } from "zod";
import { base } from "./base";
import { FreightNoteMode } from "./freight";
import { ActivityVisibility } from "./order-activity";
import { PackCheckMode, QaBoxConfirm } from "./pack-checks";

// Settings (FR-SET-05, FR-SHIP-09, FR-SET-06). Secret values never appear in any output schema here
// (NFR-SEC-03).

const LOCAL_HOST = /^(localhost|.+\.localhost)$/;

const parseUrl = (value: string) => (URL.canParse(value) ? new URL(value) : null);

/**
 * https://, or http:// for localhost and *.localhost (the dev stack). No username or password in
 * the URL: it would be stored and shown in plain text, outside the encrypted secrets.
 */
export const IntegrationUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    const url = parseUrl(value);
    return (
      url !== null &&
      (url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOST.test(url.hostname)))
    );
  }, "errors.field.urlHttps")
  .refine((value) => {
    const url = parseUrl(value);
    return url === null || (url.username === "" && url.password === "");
  }, "errors.field.urlCredentials");

/** 10/8, 172.16/12, 192.168/16, loopback 127/8 and link-local 169.254/16. */
const PRIVATE_IPV4 = /^(10\.\d+|172\.(1[6-9]|2\d|3[01])|192\.168|127\.\d+|169\.254)\.\d+\.\d+$/;
/** Loopback, unique-local fc00::/7 and link-local fe80::/10; `URL` keeps IPv6 hosts in brackets. */
const PRIVATE_IPV6 = /^\[(::1|f[cd][0-9a-f]{0,2}:.*|fe[89ab][0-9a-f]?:.*)\]$/i;
/** Names that only resolve on a local network, or a bare hostname such as `lumexia`. */
const LOCAL_NAME = /^([a-z0-9-]+|.+\.(localhost|local|lan|internal|home\.arpa))$/i;

const isLocalNetworkHost = (hostname: string) =>
  PRIVATE_IPV4.test(hostname) || PRIVATE_IPV6.test(hostname) || LOCAL_NAME.test(hostname);

/**
 * A service on the warehouse's own network (Lumexia, SPEC-lumexia): https:// anywhere, or http://
 * for a local-network host (a private or loopback IP, a bare hostname, or a .local, .lan,
 * .internal or .home.arpa name). A public host still needs https://, since the API key travels in a
 * header. No username or password in the URL, as with `IntegrationUrl`.
 */
export const LocalServiceUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    const url = parseUrl(value);
    return (
      url !== null &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLocalNetworkHost(url.hostname)))
    );
  }, "errors.field.urlHttpsOrLocal")
  .refine((value) => {
    const url = parseUrl(value);
    return url === null || (url.username === "" && url.password === "");
  }, "errors.field.urlCredentials");

const isAddress = (value: string) => z.email().safeParse(value).success;
const NAMED_ADDRESS = /^([^<>,"]+?)\s*<([^<>\s]+)>$/;

/**
 * Who app email comes from: `ops@example.com` or `Woolrus <no-reply@example.com>`. One mailbox:
 * no lists, no quoted names (Resend's `from` takes exactly these two forms).
 */
export const EmailFrom = z
  .string()
  .trim()
  .max(254)
  .refine((value) => {
    const named = NAMED_ADDRESS.exec(value);
    return named ? isAddress(named[2] as string) : isAddress(value);
  }, "errors.field.emailFrom");

const text = (max: number) => z.string().trim().min(1).max(max);

/** One US warehouse (decisions.md). Carriers require the phone number. */
export const ShipFromAddress = z.object({
  name: text(100),
  company: text(100).optional(),
  phone: z.string().trim().min(7).max(30),
  email: z.email("errors.field.email").optional(),
  address1: text(100),
  address2: text(100).optional(),
  city: text(60),
  state: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "errors.field.usState"),
  postalCode: z.string().regex(/^\d{5}(-\d{4})?$/, "errors.field.usZip"),
  country: z.literal("US"),
});
export type ShipFromAddress = z.infer<typeof ShipFromAddress>;

const slaMinutes = z.number().int().min(1).max(10_080);

/** Per-stage SLA thresholds in minutes (FR-LIST-05). Unset stages have no SLA. */
export const StageSlaMinutes = z.strictObject({
  PENDING: slaMinutes.optional(),
  PICKING: slaMinutes.optional(),
  PACKING: slaMinutes.optional(),
  QA: slaMinutes.optional(),
  READY: slaMinutes.optional(),
});
export type StageSlaMinutes = z.infer<typeof StageSlaMinutes>;

export const WeightDisplay = z.enum(["LB_OZ", "LB_DECIMAL"]);
export type WeightDisplay = z.infer<typeof WeightDisplay>;

/** Which of a box's dimensions QA shows beside its name: what fits, or what the carrier measures. */
export const BoxDimensionsShown = z.enum(["INSIDE", "OUTSIDE"]);
export type BoxDimensionsShown = z.infer<typeof BoxDimensionsShown>;

/** Which end of a time-sorted queue comes first: the QA queue, the Ready queue and its prints. */
export const TimeOrder = z.enum(["OLDEST_FIRST", "NEWEST_FIRST"]);
export type TimeOrder = z.infer<typeof TimeOrder>;

const SyncIntervalMinutes = z.number().int().min(1).max(60);
const StationIdleLockMinutes = z.number().int().min(1).max(120);
/** How long an order claim lasts after the holder last acted on it (FR-WF-07). */
const ClaimExpiryMinutes = z.number().int().min(5).max(480);
/** Most orders one picker takes in a pick batch (SPEC-picking decision 5); 50 is claimMany's ceiling. */
export const PICK_BATCH_MAX_ORDERS_CEILING = 50;
const PickBatchMaxOrders = z.number().int().min(2).max(PICK_BATCH_MAX_ORDERS_CEILING);
/** Suggested batches on the Pending queue (SPEC-picking A1). */
const PickBatchSuggestionCount = z.number().int().min(1).max(10);
/** The cart weight limit for suggestions, in whole ounces (1–500 lb; SPEC-picking A1). Null is off. */
export const PICK_BATCH_MAX_WEIGHT_OZ = { min: 16, max: 8000 } as const;
const PickBatchMaxWeightOz = z
  .number()
  .int()
  .min(PICK_BATCH_MAX_WEIGHT_OZ.min)
  .max(PICK_BATCH_MAX_WEIGHT_OZ.max)
  .nullable();
/** Null keeps customer PII forever (NFR-SEC-06). */
/** The cost guard's ratio (×) and free-shipping amount; null turns that check off (SPEC-qa). */
const LabelCostConfirmRatio = z.number().min(0.1).max(9999.99).nullable();
const LabelCostConfirmFreeCents = z.number().int().min(1).max(10_000_000).nullable();
const PiiRetentionDays = z.number().int().min(30).max(3650).nullable();
/** Most address × parcel combinations one Rate Lab run may quote (SPEC-rate-lab "Runs"). */
export const RATE_LAB_MAX_COMBINATIONS_CEILING = 2000;
const RateLabMaxCombinations = z.number().int().min(1).max(RATE_LAB_MAX_COMBINATIONS_CEILING);

/** Packing checks (SPEC-packing A1 "Settings"). Block needs a QA or Admin approval at the gate. */
const SettablePackCheckMode = z.enum(["OFF", "WARN", "BLOCK"]);
/** Over max is a physical limit: it can't be switched off (decision 11). */
const OverMaxMode = z.enum(["WARN", "BLOCK"], {
  error: (issue) => (issue.input === "OFF" ? "errors.settings.checkCannotBeOff" : undefined),
});
/** How far off the estimate a weight may be, in whole percent. */
const PackCheckWeightOffPercent = z.number().int().min(5).max(100);

export const SecretName = z.enum([
  "wooConsumerKey",
  "wooConsumerSecret",
  "wooWebhookSecret",
  "lumexiaApiKey",
  "resendApiKey",
]);
export type SecretName = z.infer<typeof SecretName>;

/** Whether a secret is set. Deliberately nothing derived from the value, not even a hint. */
export const SecretStatus = z.object({ configured: z.boolean() });
export type SecretStatus = z.infer<typeof SecretStatus>;

/** Everything an admin sees. Secrets appear only as `{ configured }` statuses, never values. */
export const AdminSettings = z.object({
  shipFromAddress: ShipFromAddress.nullable(),
  wooStoreUrl: z.string().nullable(),
  lumexiaBaseUrl: z.string().nullable(),
  emailFrom: z.string().nullable(),
  syncIntervalMinutes: z.number(),
  stationIdleLockMinutes: z.number(),
  claimExpiryMinutes: z.number(),
  pickBatchMaxOrders: z.number(),
  pickBatchSuggestionCount: z.number(),
  pickBatchMaxWeightOz: z.number().nullable(),
  /** Pick groups' catch-all name; null shows the translated default (SPEC-picking A2). */
  pickGroupCatchAllName: z.string().nullable(),
  pickGroupsAllowMultiple: z.boolean(),
  stageSlaMinutes: StageSlaMinutes,
  weightDisplay: WeightDisplay,
  boxDimensionsShown: BoxDimensionsShown,
  piiRetentionDays: z.number().nullable(),
  qaMustDifferFromPacker: z.boolean(),
  /** The QA queue's order by time entered QA (packing finished); priority is ignored. */
  qaQueueOrder: TimeOrder,
  /** The Ready queue's and multi-order prints' order by time entered Ready (QA finished). */
  readyQueueOrder: TimeOrder,
  labelCostConfirmRatio: z.number().nullable(),
  labelCostConfirmFreeCents: z.number().nullable(),
  wooTrackingEnabled: z.boolean(),
  rateLabMaxCombinations: z.number(),
  packCheckOverMax: PackCheckMode,
  packCheckUnderMin: PackCheckMode,
  packCheckWeightOff: PackCheckMode,
  packCheckWeightStale: PackCheckMode,
  packCheckNoFit: PackCheckMode,
  packCheckBoxNotScanned: PackCheckMode,
  packCheckCustomDimensions: PackCheckMode,
  packCheckWeightOffPercent: z.number(),
  qaBoxConfirm: QaBoxConfirm,
  /** Settings → Freight (SPEC-freight "Freight settings"). */
  freightNoteMode: FreightNoteMode,
  freightRequirePlacards: z.boolean(),
  freightPrintTogether: z.boolean(),
  /** Which activity parts each role sees (SPEC-order-activity "Visibility"). */
  activityVisibility: ActivityVisibility,
  secrets: z.record(SecretName, SecretStatus),
});
export type AdminSettings = z.infer<typeof AdminSettings>;

/** The operational values every signed-in user's UI needs. */
export const PublicSettings = AdminSettings.pick({
  weightDisplay: true,
  boxDimensionsShown: true,
  stationIdleLockMinutes: true,
  claimExpiryMinutes: true,
  pickBatchMaxOrders: true,
  stageSlaMinutes: true,
  packCheckOverMax: true,
  packCheckUnderMin: true,
  packCheckWeightOff: true,
  packCheckWeightStale: true,
  packCheckNoFit: true,
  packCheckBoxNotScanned: true,
  packCheckCustomDimensions: true,
  packCheckWeightOffPercent: true,
  qaBoxConfirm: true,
});
export type PublicSettings = z.infer<typeof PublicSettings>;

/** Partial: omitted fields are left as they are. */
export const UpdateSettingsInput = z.object({
  shipFromAddress: ShipFromAddress.optional(),
  wooStoreUrl: IntegrationUrl.nullable().optional(),
  lumexiaBaseUrl: LocalServiceUrl.nullable().optional(),
  emailFrom: EmailFrom.nullable().optional(),
  syncIntervalMinutes: SyncIntervalMinutes.optional(),
  stationIdleLockMinutes: StationIdleLockMinutes.optional(),
  claimExpiryMinutes: ClaimExpiryMinutes.optional(),
  pickBatchMaxOrders: PickBatchMaxOrders.optional(),
  pickBatchSuggestionCount: PickBatchSuggestionCount.optional(),
  pickBatchMaxWeightOz: PickBatchMaxWeightOz.optional(),
  /** Unique among the pick groups' names, ignoring case. */
  pickGroupCatchAllName: z.string().trim().min(1).max(60).nullable().optional(),
  pickGroupsAllowMultiple: z.boolean().optional(),
  stageSlaMinutes: StageSlaMinutes.optional(),
  weightDisplay: WeightDisplay.optional(),
  boxDimensionsShown: BoxDimensionsShown.optional(),
  piiRetentionDays: PiiRetentionDays.optional(),
  qaMustDifferFromPacker: z.boolean().optional(),
  qaQueueOrder: TimeOrder.optional(),
  readyQueueOrder: TimeOrder.optional(),
  labelCostConfirmRatio: LabelCostConfirmRatio.optional(),
  labelCostConfirmFreeCents: LabelCostConfirmFreeCents.optional(),
  /** On is refused while the store lacks the AST plugin's route (SPEC-shipping "Tracking switch"). */
  wooTrackingEnabled: z.boolean().optional(),
  rateLabMaxCombinations: RateLabMaxCombinations.optional(),
  packCheckOverMax: OverMaxMode.optional(),
  packCheckUnderMin: SettablePackCheckMode.optional(),
  packCheckWeightOff: SettablePackCheckMode.optional(),
  packCheckWeightStale: SettablePackCheckMode.optional(),
  packCheckNoFit: SettablePackCheckMode.optional(),
  packCheckBoxNotScanned: SettablePackCheckMode.optional(),
  packCheckCustomDimensions: SettablePackCheckMode.optional(),
  packCheckWeightOffPercent: PackCheckWeightOffPercent.optional(),
  qaBoxConfirm: QaBoxConfirm.optional(),
  freightNoteMode: FreightNoteMode.optional(),
  freightRequirePlacards: z.boolean().optional(),
  freightPrintTogether: z.boolean().optional(),
  activityVisibility: ActivityVisibility.optional(),
});
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInput>;

/**
 * An update's result. `clearedSecrets` names the secrets it removed because an integration URL
 * changed origin (scheme, host or port): saved keys never follow a URL to another server.
 */
export const UpdateSettingsResult = AdminSettings.extend({ clearedSecrets: z.array(SecretName) });
export type UpdateSettingsResult = z.infer<typeof UpdateSettingsResult>;

/** Write-only: the value is never returned by any procedure. */
export const SetSecretInput = z.object({
  name: SecretName,
  value: z.string().trim().min(1).max(500),
});
export type SetSecretInput = z.infer<typeof SetSecretInput>;

export const ClearSecretInput = z.object({ name: SecretName });
export type ClearSecretInput = z.infer<typeof ClearSecretInput>;

/** Send test email: like Test connection, a failure is a result the card shows. */
export const SendTestEmailResult = z.discriminatedUnion("ok", [
  /** `log`: Resend isn't configured, so the email went to the server log, not the inbox. */
  z.object({ ok: z.literal(true), to: z.string(), via: z.enum(["resend", "log"]) }),
  z.object({ ok: z.literal(false), messageKey: z.string() }),
]);
export type SendTestEmailResult = z.infer<typeof SendTestEmailResult>;

export const settings = {
  get: base
    .route({
      method: "GET",
      path: "/settings",
      tags: ["Settings"],
      summary: "All settings (admin)",
    })
    .output(AdminSettings),

  public: base
    .route({
      method: "GET",
      path: "/settings/public",
      tags: ["Settings"],
      summary: "Operational settings for every signed-in user",
    })
    .output(PublicSettings),

  update: base
    .route({ method: "PATCH", path: "/settings", tags: ["Settings"], summary: "Update settings" })
    .input(UpdateSettingsInput)
    .output(UpdateSettingsResult),

  setSecret: base
    .route({
      method: "PUT",
      path: "/settings/secrets/{name}",
      tags: ["Settings"],
      summary: "Set an integration secret (write-only)",
    })
    .input(SetSecretInput)
    .output(AdminSettings),

  clearSecret: base
    .route({
      method: "DELETE",
      path: "/settings/secrets/{name}",
      tags: ["Settings"],
      summary: "Clear an integration secret",
    })
    .input(ClearSecretInput)
    .output(AdminSettings),

  sendTestEmail: base
    .route({
      method: "POST",
      path: "/settings/email/test",
      tags: ["Settings"],
      summary: "Send a test email to your own address",
    })
    .output(SendTestEmailResult),
};
