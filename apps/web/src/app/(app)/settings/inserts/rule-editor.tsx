"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import type {
  InsertRule,
  InsertRuleConditionInput,
  KitItem,
  LineItemCondition,
  UpdateInsertRuleInput,
} from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import {
  Button,
  Checkbox,
  NumberField,
  Radio,
  RadioGroup,
  SelectField,
  Switch,
  TextField,
} from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";
import { ItemLabel, ItemSearch } from "../kits/kits-manager";
import { useConditionTargets, useImpactMessage, useInvalidateInserts } from "./rule-summary";

type ConditionType = InsertRuleConditionInput["type"];
const conditionTypes: ConditionType[] = [
  "lineItem",
  "shippingMethod",
  "itemQuantity",
  "orderWeight",
  "orderTotal",
  "shipToCountry",
  "zone",
  "pickGroup",
];
const MAX_CONDITIONS = 5;
type ZoneMode = "in" | "notIn" | "freight" | "notFreight";

/** Every condition kind's inputs at once, so switching kind keeps what was typed. */
type ConditionForm = {
  key: string;
  type: ConditionType;
  match: LineItemCondition["match"];
  value: string;
  contains: string;
  min: number;
  minLb: number;
  /** Dollars; NaN is empty. */
  minTotal: number;
  maxTotal: number;
  countries: string;
  countriesNot: boolean;
  zoneMode: ZoneMode;
  zoneIds: string[];
  pickGroupId: string;
};

type FormState = {
  name: string;
  enabled: boolean;
  kind: "kit" | "product";
  kitId: string;
  item: KitItem | null;
  quantity: number;
  conditions: ConditionForm[];
  firstOrderOnly: boolean;
  chancePercent: number;
  /** NaN is no cap. */
  maxPer24h: number;
  maxPer7d: number;
  maxTotal: number;
  onlyInStock: boolean;
  /** YYYY-MM-DD in the browser's time zone, or empty. */
  startDay: string;
  endDay: string;
  /** Dollars. */
  customsValue: number;
  exclusive: boolean;
};

const emptyCondition = (): ConditionForm => ({
  key: randomUUID(),
  type: "orderTotal",
  match: "sku",
  value: "",
  contains: "",
  min: Number.NaN,
  minLb: Number.NaN,
  minTotal: Number.NaN,
  maxTotal: Number.NaN,
  countries: "",
  countriesNot: false,
  zoneMode: "notFreight",
  zoneIds: [],
  pickGroupId: "",
});

const blank = (): FormState => ({
  name: "",
  enabled: true,
  kind: "kit",
  kitId: "",
  item: null,
  quantity: 1,
  conditions: [],
  firstOrderOnly: false,
  chancePercent: 100,
  maxPer24h: Number.NaN,
  maxPer7d: Number.NaN,
  maxTotal: Number.NaN,
  onlyInStock: false,
  startDay: "",
  endDay: "",
  customsValue: 1,
  exclusive: false,
});

const pad = (n: number) => String(n).padStart(2, "0");
/** The local calendar day of an instant, as the date input shows it. */
export const toDay = (date: Date | null) =>
  date ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` : "";
/** A day's first or last instant in the browser's time zone (SPEC-inserts "When": inclusive). */
export function fromDay(day: string, end: boolean): Date | null {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) return null;
  return end ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d);
}

const cents = (dollars: number) => Math.round(dollars * 100);
const capOf = (n: number) => (Number.isNaN(n) ? null : n);

function fromCondition(c: InsertRule["conditions"][number]): ConditionForm {
  const form = { ...emptyCondition(), type: c.type };
  switch (c.type) {
    case "lineItem":
      return { ...form, match: c.match, value: c.value };
    case "shippingMethod":
      return { ...form, contains: c.contains };
    case "itemQuantity":
      return { ...form, min: c.min };
    case "orderWeight":
      return { ...form, minLb: c.minLb };
    case "orderTotal":
      return {
        ...form,
        minTotal: c.minCents / 100,
        maxTotal: c.maxCents === undefined ? Number.NaN : c.maxCents / 100,
      };
    case "shipToCountry":
      return { ...form, countries: c.countries.join(", "), countriesNot: c.not };
    case "zone":
      if (c.freightMode !== undefined) {
        return { ...form, zoneMode: c.freightMode !== c.not ? "freight" : "notFreight" };
      }
      return { ...form, zoneMode: c.not ? "notIn" : "in", zoneIds: c.zoneIds ?? [] };
    case "pickGroup":
      return { ...form, pickGroupId: c.pickGroupId };
  }
}

function toCondition(form: ConditionForm): InsertRuleConditionInput {
  switch (form.type) {
    case "lineItem":
      return { type: "lineItem", match: form.match, value: form.value };
    case "shippingMethod":
      return { type: "shippingMethod", contains: form.contains };
    case "itemQuantity":
      return { type: "itemQuantity", min: form.min };
    case "orderWeight":
      return { type: "orderWeight", minLb: form.minLb };
    case "orderTotal":
      return {
        type: "orderTotal",
        minCents: cents(form.minTotal),
        ...(Number.isNaN(form.maxTotal) ? {} : { maxCents: cents(form.maxTotal) }),
      };
    case "shipToCountry":
      return {
        type: "shipToCountry",
        countries: form.countries
          .split(/[,\s]+/)
          .map((code) => code.trim())
          .filter(Boolean),
        not: form.countriesNot,
      };
    case "zone":
      if (form.zoneMode === "freight" || form.zoneMode === "notFreight") {
        return { type: "zone", freightMode: form.zoneMode === "freight" };
      }
      return { type: "zone", zoneIds: form.zoneIds, not: form.zoneMode === "notIn" };
    case "pickGroup":
      return { type: "pickGroup", pickGroupId: form.pickGroupId };
  }
}

function toForm(rule: InsertRule): FormState {
  return {
    name: rule.name,
    enabled: rule.enabled,
    kind: rule.what.kind,
    kitId: rule.what.kind === "kit" ? rule.what.kitId : "",
    item: rule.what.kind === "product" ? rule.what : null,
    quantity: rule.quantity,
    conditions: rule.conditions.map(fromCondition),
    firstOrderOnly: rule.firstOrderOnly,
    chancePercent: rule.chancePercent,
    maxPer24h: rule.maxPer24h ?? Number.NaN,
    maxPer7d: rule.maxPer7d ?? Number.NaN,
    maxTotal: rule.maxTotal ?? Number.NaN,
    onlyInStock: rule.onlyInStock,
    startDay: toDay(rule.startsAt),
    endDay: toDay(rule.endsAt),
    customsValue: rule.customsValueCents / 100,
    exclusive: rule.exclusive,
  };
}

function toFields(form: FormState): Omit<UpdateInsertRuleInput, "id" | "expectedRevision"> {
  return {
    name: form.name,
    enabled: form.enabled,
    what:
      form.kind === "kit"
        ? { kind: "kit", kitId: form.kitId }
        : {
            kind: "product",
            productId: form.item?.productId ?? "",
            variationId: form.item?.variationId ?? null,
          },
    quantity: form.quantity,
    conditions: form.conditions.map(toCondition),
    firstOrderOnly: form.firstOrderOnly,
    chancePercent: form.chancePercent,
    maxPer24h: capOf(form.maxPer24h),
    maxPer7d: capOf(form.maxPer7d),
    maxTotal: capOf(form.maxTotal),
    onlyInStock: form.onlyInStock,
    startsAt: fromDay(form.startDay, false),
    endsAt: fromDay(form.endDay, true),
    customsValueCents: cents(form.customsValue),
    exclusive: form.exclusive,
  };
}

const dollars = { style: "currency", currency: "USD" } as const;

/** Add (no `rule`) or edit an insert rule, grouped What / Which orders / How many / When / Customs. */
export function RuleDialog({ rule }: { rule?: InsertRule }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidateInserts();
  const withImpact = useImpactMessage();
  const kits = useQuery(orpc.kits.list.queryOptions({ input: { includeArchived: false } }));
  const [form, setForm] = useState<FormState>(() => (rule ? toForm(rule) : blank()));
  // The revision the form was filled from: a save made since then (a refetch may already show it)
  // must refuse this one, so it's captured on open, not read from props at save time.
  const [revision, setRevision] = useState(rule?.revision);
  // One key per dialog opening: a retried submission can't create two rules.
  const [idempotencyKey, setIdempotencyKey] = useState(() => randomUUID());
  const edit = (patch: Partial<FormState>) => setForm((current) => ({ ...current, ...patch }));
  const editCondition = (key: string, patch: Partial<ConditionForm>) =>
    setForm((current) => ({
      ...current,
      conditions: current.conditions.map((c) => (c.key === key ? { ...c, ...patch } : c)),
    }));

  const save = useMutation({
    mutationFn: (input: FormState) => {
      const fields = toFields(input);
      return rule
        ? client.inserts.update({
            ...fields,
            id: rule.id,
            expectedRevision: revision ?? rule.revision,
          })
        : client.inserts.create({ ...fields, idempotencyKey });
    },
    onSuccess: (saved) =>
      toast.success(
        withImpact(
          t(rule ? "inserts.updated" : "inserts.created", { name: saved.name }),
          saved.impact,
        ),
      ),
    onSettled: invalidate,
  });

  // An edited rule keeps a kit archived since; any other choice is an active kit.
  const kitOptions = (kits.data ?? []).map((kit) => ({ id: kit.id, label: kit.name }));
  if (rule?.what.kind === "kit" && rule.what.archived) {
    kitOptions.push({
      id: rule.what.kitId,
      label: t("inserts.kitArchived", { name: rule.what.name }),
    });
  }
  const title = rule ? t("inserts.editRule", { name: rule.name }) : t("inserts.add");
  const canSave = form.kind === "kit" ? form.kitId !== "" : form.item !== null;

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(rule ? toForm(rule) : blank());
        setRevision(rule?.revision);
        setIdempotencyKey(randomUUID());
        save.reset();
      }}
    >
      {rule ? (
        <Button
          className="btn-ghost btn-sm"
          aria-label={t("inserts.editRule", { name: rule.name })}
        >
          {t("inserts.edit")}
        </Button>
      ) : (
        <Button>{t("inserts.add")}</Button>
      )}
      <Dialog title={title}>
        {(close) => (
          <Form
            className="space-y-4"
            validationErrors={fieldErrors(save.error)}
            onSubmit={(event) => {
              event.preventDefault();
              save.mutateAsync(form).then(close, () => {});
            }}
          >
            <TextField
              label={t("inserts.name")}
              name="name"
              isRequired
              maxLength={120}
              value={form.name}
              onChange={(name) => edit({ name })}
              autoFocus
            />
            <Switch isSelected={form.enabled} onChange={(enabled) => edit({ enabled })}>
              {t("inserts.enabled")}
            </Switch>

            <fieldset className="space-y-1">
              <legend className="fieldset-legend text-lg">{t("inserts.groups.what")}</legend>
              <RadioGroup
                label={t("inserts.whatKind")}
                value={form.kind}
                onChange={(kind) => edit({ kind: kind as FormState["kind"] })}
              >
                <Radio value="kit">{t("inserts.kinds.kit")}</Radio>
                <Radio value="product">{t("inserts.kinds.product")}</Radio>
              </RadioGroup>
              {form.kind === "kit" ? (
                kitOptions.length === 0 ? (
                  <p className="text-sm text-base-content/70">{t("inserts.noKits")}</p>
                ) : (
                  <SelectField
                    label={t("inserts.kit")}
                    name="what"
                    isRequired
                    options={kitOptions}
                    selectedKey={form.kitId || null}
                    onSelectionChange={(key) => edit({ kitId: String(key) })}
                  />
                )
              ) : form.item ? (
                <div className="flex items-center gap-2">
                  <span className="grow">
                    <ItemLabel item={form.item} />
                  </span>
                  <Button className="btn-ghost btn-sm" onPress={() => edit({ item: null })}>
                    {t("inserts.changeProduct")}
                  </Button>
                </div>
              ) : (
                <ItemSearch
                  label={t("inserts.findProduct")}
                  actionLabel={(name) => t("inserts.useProduct", { name })}
                  exclude={() => false}
                  onPick={(item) => edit({ item })}
                />
              )}
              <div className="w-40">
                <NumberField
                  label={t("inserts.quantity")}
                  description={t("inserts.quantityHint")}
                  name="quantity"
                  isRequired
                  minValue={1}
                  maxValue={20}
                  step={1}
                  value={form.quantity}
                  onChange={(quantity) => edit({ quantity })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-2">
              <legend className="fieldset-legend text-lg">{t("inserts.groups.which")}</legend>
              <p className="text-sm text-base-content/70">{t("inserts.conditions")}</p>
              {form.conditions.map((condition, index) => (
                <ConditionFields
                  key={condition.key}
                  n={index + 1}
                  condition={condition}
                  onChange={(patch) => editCondition(condition.key, patch)}
                  onRemove={() =>
                    edit({ conditions: form.conditions.filter((c) => c.key !== condition.key) })
                  }
                />
              ))}
              {form.conditions.length < MAX_CONDITIONS ? (
                <Button
                  className="btn-outline btn-sm"
                  onPress={() => edit({ conditions: [...form.conditions, emptyCondition()] })}
                >
                  {t("zoneRules.addCondition")}
                </Button>
              ) : (
                <p className="text-sm text-base-content/70">{t("zoneRules.maxConditions")}</p>
              )}
              <Checkbox
                isSelected={form.firstOrderOnly}
                onChange={(firstOrderOnly) => edit({ firstOrderOnly })}
              >
                <span>
                  {t("inserts.firstOrderOnly")}
                  <span className="block text-sm text-base-content/70">
                    {t("inserts.firstOrderOnlyHint")}
                  </span>
                </span>
              </Checkbox>
              <div className="w-40">
                <NumberField
                  label={t("inserts.chance")}
                  description={t("inserts.chanceHint")}
                  name="chancePercent"
                  isRequired
                  minValue={1}
                  maxValue={100}
                  step={1}
                  value={form.chancePercent}
                  onChange={(chancePercent) => edit({ chancePercent })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-1">
              <legend className="fieldset-legend text-lg">{t("inserts.groups.howMany")}</legend>
              <p className="text-sm text-base-content/70">{t("inserts.capsHint")}</p>
              <div className="grid gap-x-4 sm:grid-cols-3">
                {(
                  [
                    ["maxPer24h", "inserts.maxPer24h"],
                    ["maxPer7d", "inserts.maxPer7d"],
                    ["maxTotal", "inserts.maxTotalCap"],
                  ] as const
                ).map(([field, label]) => (
                  <NumberField
                    key={field}
                    label={t(label)}
                    name={field}
                    minValue={1}
                    step={1}
                    value={form[field]}
                    onChange={(value) => edit({ [field]: value })}
                  />
                ))}
              </div>
              <Checkbox
                isSelected={form.onlyInStock}
                onChange={(onlyInStock) => edit({ onlyInStock })}
              >
                {t("inserts.onlyInStock")}
              </Checkbox>
              <Checkbox isSelected={form.exclusive} onChange={(exclusive) => edit({ exclusive })}>
                {t("inserts.exclusive")}
              </Checkbox>
            </fieldset>

            <fieldset className="space-y-1">
              <legend className="fieldset-legend text-lg">{t("inserts.groups.when")}</legend>
              <p className="text-sm text-base-content/70">{t("inserts.windowHint")}</p>
              <div className="grid gap-x-4 sm:grid-cols-2">
                <TextField
                  label={t("inserts.startsAt")}
                  name="startsAt"
                  type="date"
                  value={form.startDay}
                  onChange={(startDay) => edit({ startDay })}
                />
                <TextField
                  label={t("inserts.endsAt")}
                  name="endsAt"
                  type="date"
                  value={form.endDay}
                  onChange={(endDay) => edit({ endDay })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-1">
              <legend className="fieldset-legend text-lg">{t("inserts.groups.customs")}</legend>
              <div className="w-56">
                <NumberField
                  label={t("inserts.customsValue")}
                  description={t("inserts.customsValueHint")}
                  name="customsValueCents"
                  isRequired
                  minValue={0}
                  maxValue={100}
                  formatOptions={dollars}
                  value={form.customsValue}
                  onChange={(customsValue) => edit({ customsValue })}
                />
              </div>
            </fieldset>

            {save.error && (
              <p role="alert" className="text-error">
                {errorMessage(save.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" isPending={save.isPending} isDisabled={!canSave}>
                {t("common.save")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

function ConditionFields({
  n,
  condition,
  onChange,
  onRemove,
}: {
  n: number;
  condition: ConditionForm;
  onChange: (patch: Partial<ConditionForm>) => void;
  onRemove: () => void;
}) {
  const t = useTranslations();
  const { zones, pickGroups } = useConditionTargets();
  const prefix = `conditions.${n - 1}`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group inside the rule's fieldset, named per condition.
    <div
      role="group"
      aria-label={t("zoneRules.conditionN", { n })}
      className="rounded-box border border-base-300 p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <SelectField
          label={t("zoneRules.type")}
          name={prefix}
          options={conditionTypes.map((type) => ({ id: type, label: t(`inserts.types.${type}`) }))}
          selectedKey={condition.type}
          onSelectionChange={(type) => onChange({ type: type as ConditionType })}
        />
        <Button
          className="btn-ghost btn-sm mt-8 text-error"
          aria-label={t("zoneRules.removeCondition", { n })}
          onPress={onRemove}
        >
          ✕
        </Button>
      </div>
      {condition.type === "lineItem" && (
        <div className="grid gap-x-4 sm:grid-cols-2">
          <RadioGroup
            label={t("zoneRules.match")}
            value={condition.match}
            onChange={(match) => onChange({ match: match as ConditionForm["match"] })}
          >
            <Radio value="sku">{t("zoneRules.matchBy.sku")}</Radio>
            <Radio value="name">{t("zoneRules.matchBy.name")}</Radio>
            <Radio value="nameContains">{t("zoneRules.matchBy.nameContains")}</Radio>
          </RadioGroup>
          <TextField
            label={t(`zoneRules.matchBy.${condition.match}`)}
            name={`${prefix}.value`}
            isRequired
            maxLength={200}
            value={condition.value}
            onChange={(value) => onChange({ value })}
          />
        </div>
      )}
      {condition.type === "shippingMethod" && (
        <TextField
          label={t("zoneRules.contains")}
          description={t("zoneRules.containsHint")}
          name={`${prefix}.contains`}
          isRequired
          maxLength={200}
          value={condition.contains}
          onChange={(contains) => onChange({ contains })}
        />
      )}
      {condition.type === "itemQuantity" && (
        <NumberField
          label={t("zoneRules.minItems")}
          description={t("zoneRules.minItemsHint")}
          name={`${prefix}.min`}
          isRequired
          minValue={1}
          maxValue={100_000}
          formatOptions={{ maximumFractionDigits: 0 }}
          value={condition.min}
          onChange={(min) => onChange({ min })}
        />
      )}
      {condition.type === "orderWeight" && (
        <NumberField
          label={t("zoneRules.minLb")}
          description={t("zoneRules.minLbHint")}
          name={`${prefix}.minLb`}
          isRequired
          minValue={0.01}
          maxValue={100_000}
          formatOptions={{ maximumFractionDigits: 2 }}
          value={condition.minLb}
          onChange={(minLb) => onChange({ minLb })}
        />
      )}
      {condition.type === "orderTotal" && (
        <div className="grid gap-x-4 sm:grid-cols-2">
          <NumberField
            label={t("inserts.minTotal")}
            name={`${prefix}.minCents`}
            isRequired
            minValue={0}
            maxValue={1_000_000}
            formatOptions={dollars}
            value={condition.minTotal}
            onChange={(minTotal) => onChange({ minTotal })}
          />
          <NumberField
            label={t("inserts.maxTotal")}
            name={`${prefix}.maxCents`}
            minValue={0}
            maxValue={1_000_000}
            formatOptions={dollars}
            value={condition.maxTotal}
            onChange={(maxTotal) => onChange({ maxTotal })}
          />
        </div>
      )}
      {condition.type === "shipToCountry" && (
        <>
          <TextField
            label={t("inserts.countries")}
            description={t("inserts.countriesHint")}
            name={`${prefix}.countries`}
            isRequired
            maxLength={120}
            value={condition.countries}
            onChange={(countries) => onChange({ countries })}
          />
          <Checkbox
            isSelected={condition.countriesNot}
            onChange={(countriesNot) => onChange({ countriesNot })}
          >
            {t("inserts.countriesNot")}
          </Checkbox>
        </>
      )}
      {condition.type === "zone" && (
        <>
          <RadioGroup
            label={t("inserts.zoneMode")}
            value={condition.zoneMode}
            onChange={(zoneMode) => onChange({ zoneMode: zoneMode as ZoneMode })}
          >
            {(["notFreight", "freight", "in", "notIn"] as const).map((mode) => (
              <Radio key={mode} value={mode}>
                {t(`inserts.zoneModes.${mode}`)}
              </Radio>
            ))}
          </RadioGroup>
          {(condition.zoneMode === "in" || condition.zoneMode === "notIn") && (
            // biome-ignore lint/a11y/useSemanticElements: the zones' checkboxes, named as one group.
            <div role="group" aria-label={t("inserts.zones")} className="flex flex-wrap gap-x-6">
              {zones
                .filter((zone) => !zone.archived || condition.zoneIds.includes(zone.id))
                .map((zone) => (
                  <Checkbox
                    key={zone.id}
                    isSelected={condition.zoneIds.includes(zone.id)}
                    onChange={(on) =>
                      onChange({
                        zoneIds: on
                          ? [...condition.zoneIds, zone.id]
                          : condition.zoneIds.filter((id) => id !== zone.id),
                      })
                    }
                  >
                    {zone.name}
                  </Checkbox>
                ))}
            </div>
          )}
        </>
      )}
      {condition.type === "pickGroup" && (
        <SelectField
          label={t("inserts.pickGroup")}
          name={`${prefix}.pickGroupId`}
          isRequired
          options={pickGroups.map((group) => ({ id: group.id, label: group.name }))}
          selectedKey={condition.pickGroupId || null}
          onSelectionChange={(key) => onChange({ pickGroupId: String(key) })}
        />
      )}
    </div>
  );
}
