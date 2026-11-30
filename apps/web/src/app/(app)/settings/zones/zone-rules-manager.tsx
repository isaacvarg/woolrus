"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LineItemCondition, ZoneRule, ZoneRuleCondition } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import {
  Button,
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

type ConditionType = ZoneRuleCondition["type"];
const conditionTypes: ConditionType[] = [
  "lineItem",
  "shippingMethod",
  "itemQuantity",
  "orderWeight",
];
const MAX_CONDITIONS = 5;

/** Every condition type's inputs at once, so switching type keeps what was typed. */
type ConditionForm = {
  key: string;
  type: ConditionType;
  match: LineItemCondition["match"];
  value: string;
  contains: string;
  min: number;
  minLb: number;
};

type FormState = { name: string; zoneId: string; conditions: ConditionForm[] };

const emptyCondition = (): ConditionForm => ({
  key: randomUUID(),
  type: "shippingMethod",
  match: "sku",
  value: "",
  contains: "",
  min: Number.NaN,
  minLb: Number.NaN,
});

function toForm(rule: ZoneRule): FormState {
  return {
    name: rule.name,
    zoneId: rule.zoneId,
    conditions: rule.conditions.map((condition) => ({ ...emptyCondition(), ...condition })),
  };
}

function toCondition(form: ConditionForm): ZoneRuleCondition {
  switch (form.type) {
    case "lineItem":
      return { type: "lineItem", match: form.match, value: form.value };
    case "shippingMethod":
      return { type: "shippingMethod", contains: form.contains };
    case "itemQuantity":
      return { type: "itemQuantity", min: form.min };
    case "orderWeight":
      return { type: "orderWeight", minLb: form.minLb };
  }
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.zoneRules.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.zones.key() }),
    ]);
}

function useSummary() {
  const t = useTranslations();
  const one = (condition: ZoneRuleCondition): string => {
    switch (condition.type) {
      case "lineItem":
        return t("zoneRules.summary.lineItem", { match: condition.match, value: condition.value });
      case "shippingMethod":
        return t("zoneRules.summary.shippingMethod", { contains: condition.contains });
      case "itemQuantity":
        return t("zoneRules.summary.itemQuantity", { min: condition.min });
      case "orderWeight":
        return t("zoneRules.summary.orderWeight", { minLb: condition.minLb });
    }
  };
  return (conditions: readonly ZoneRuleCondition[]) =>
    conditions.map(one).join(` ${t("zoneRules.and")} `);
}

/**
 * Settings → Zones → Zone rules (SPEC-zones "Placing orders"): an ordered list where the first
 * enabled match places a new order. Add, edit, enable, reorder, delete and test.
 */
export function ZoneRulesManager() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const summary = useSummary();
  const rules = useQuery(orpc.zoneRules.list.queryOptions());

  const toggle = useMutation({
    mutationFn: (rule: ZoneRule) =>
      client.zoneRules.update({ id: rule.id, enabled: !rule.enabled }),
    onSuccess: (rule) =>
      toast.success(
        t(rule.enabled ? "zoneRules.enabledToast" : "zoneRules.disabledToast", { name: rule.name }),
      ),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });

  // A list changed by another admin since it loaded is refused (conflict); the refetch shows it.
  const reorder = useMutation({
    mutationFn: (ids: string[]) => client.zoneRules.reorder({ ids }),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });
  const move = (index: number, by: -1 | 1) => {
    const ids = (rules.data ?? []).map((rule) => rule.id);
    const [id] = ids.splice(index, 1);
    if (id === undefined) return;
    ids.splice(index + by, 0, id);
    reorder.mutate(ids);
  };

  if (rules.isPending) return <p>{t("common.loading")}</p>;
  if (rules.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(rules.error)}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-end gap-2">
        <TestDialog />
        <RuleDialog />
      </div>
      <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
        <table className="table" aria-label={t("zoneRules.title")}>
          <thead>
            <tr>
              <th>{t("zoneRules.position")}</th>
              <th>{t("zoneRules.rule")}</th>
              <th>{t("zoneRules.zone")}</th>
              <th>{t("zoneRules.enabled")}</th>
              <th>
                <span className="sr-only">{t("zoneRules.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rules.data.length === 0 && (
              <tr>
                <td colSpan={5}>{t("zoneRules.empty")}</td>
              </tr>
            )}
            {rules.data.map((rule, index) => (
              <tr key={rule.id} className={rule.enabled ? undefined : "text-base-content/50"}>
                <td>{index + 1}</td>
                {/* Conditions under the name, so the row fits a tablet without scrolling sideways. */}
                <td className="break-words">
                  <p className="font-medium">{rule.name}</p>
                  <p className="text-sm text-base-content/70">{summary(rule.conditions)}</p>
                </td>
                <td>{rule.zoneName}</td>
                <td>
                  <Switch
                    isSelected={rule.enabled}
                    isDisabled={toggle.isPending}
                    onChange={() => toggle.mutate(rule)}
                  >
                    <span className="sr-only">
                      {t("zoneRules.enableRule", { name: rule.name })}
                    </span>
                  </Switch>
                </td>
                <td>
                  <div className="flex justify-end gap-1">
                    <Button
                      className="btn-ghost btn-square"
                      aria-label={t("zoneRules.moveUp", { name: rule.name })}
                      isDisabled={index === 0 || reorder.isPending}
                      onPress={() => move(index, -1)}
                    >
                      ↑
                    </Button>
                    <Button
                      className="btn-ghost btn-square"
                      aria-label={t("zoneRules.moveDown", { name: rule.name })}
                      isDisabled={index === rules.data.length - 1 || reorder.isPending}
                      onPress={() => move(index, 1)}
                    >
                      ↓
                    </Button>
                    <RuleDialog rule={rule} />
                    <DeleteDialog rule={rule} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Add (no `rule`) or edit a rule. New rules start enabled, at the end of the list. */
function RuleDialog({ rule }: { rule?: ZoneRule }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidate();
  // Rules can't target an archived zone, so only unarchived ones are offered.
  const zones = useQuery(orpc.zones.list.queryOptions({ input: { includeArchived: false } }));
  const blank = (): FormState => ({
    name: "",
    zoneId: zones.data?.find((zone) => !zone.isDefault)?.id ?? "",
    conditions: [emptyCondition()],
  });
  const [form, setForm] = useState<FormState>(() => (rule ? toForm(rule) : blank()));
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
      const fields = {
        name: input.name,
        zoneId: input.zoneId,
        conditions: input.conditions.map(toCondition),
      };
      return rule
        ? client.zoneRules.update({ id: rule.id, ...fields })
        : client.zoneRules.create({ idempotencyKey, ...fields });
    },
    onSuccess: (saved) =>
      toast.success(t(rule ? "zoneRules.updated" : "zoneRules.created", { name: saved.name })),
    onSettled: invalidate,
  });

  const title = rule ? t("zoneRules.editRule", { name: rule.name }) : t("zoneRules.add");
  const zoneOptions = (zones.data ?? []).map((zone) => ({ id: zone.id, label: zone.name }));

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(rule ? toForm(rule) : blank());
        setIdempotencyKey(randomUUID());
        save.reset();
      }}
    >
      {rule ? (
        <Button
          className="btn-ghost btn-sm"
          aria-label={t("zoneRules.editRule", { name: rule.name })}
        >
          {t("zoneRules.edit")}
        </Button>
      ) : (
        <Button>{t("zoneRules.add")}</Button>
      )}
      <Dialog title={title}>
        {(close) => (
          <Form
            className="space-y-2"
            validationErrors={fieldErrors(save.error)}
            onSubmit={(event) => {
              event.preventDefault();
              save.mutateAsync(form).then(close, () => {});
            }}
          >
            <TextField
              label={t("zoneRules.name")}
              name="name"
              isRequired
              maxLength={80}
              value={form.name}
              onChange={(name) => edit({ name })}
              autoFocus
            />
            <SelectField
              label={t("zoneRules.zone")}
              name="zoneId"
              isRequired
              options={zoneOptions}
              selectedKey={form.zoneId || null}
              onSelectionChange={(key) => edit({ zoneId: String(key) })}
            />
            <fieldset className="space-y-3">
              <legend className="fieldset-legend">{t("zoneRules.conditions")}</legend>
              {form.conditions.map((condition, index) => (
                <ConditionFields
                  key={condition.key}
                  n={index + 1}
                  condition={condition}
                  canRemove={form.conditions.length > 1}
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
              <Button type="submit" isPending={save.isPending}>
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
  canRemove,
  onChange,
  onRemove,
}: {
  n: number;
  condition: ConditionForm;
  canRemove: boolean;
  onChange: (patch: Partial<ConditionForm>) => void;
  onRemove: () => void;
}) {
  const t = useTranslations();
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
          options={conditionTypes.map((type) => ({
            id: type,
            label: t(`zoneRules.types.${type}`),
          }))}
          selectedKey={condition.type}
          onSelectionChange={(type) => onChange({ type: type as ConditionType })}
        />
        {canRemove && (
          <Button
            className="btn-ghost btn-sm mt-8 text-error"
            aria-label={t("zoneRules.removeCondition", { n })}
            onPress={onRemove}
          >
            ✕
          </Button>
        )}
      </div>
      {condition.type === "lineItem" && (
        <div className="grid gap-x-4 sm:grid-cols-2">
          <RadioGroup
            label={t("zoneRules.match")}
            name={`${prefix}.match`}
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
    </div>
  );
}

function DeleteDialog({ rule }: { rule: ZoneRule }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const remove = useMutation({
    mutationFn: () => client.zoneRules.delete({ id: rule.id }),
    onSuccess: () => toast.success(t("zoneRules.deleted", { name: rule.name })),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });

  return (
    <DialogTrigger>
      <Button
        className="btn-ghost btn-sm text-error"
        aria-label={t("zoneRules.deleteRule", { name: rule.name })}
      >
        {t("zoneRules.delete")}
      </Button>
      <Dialog title={t("zoneRules.deleteRule", { name: rule.name })}>
        {(close) => (
          <>
            <p>{t("zoneRules.deleteBody")}</p>
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("common.cancel")}
              </Button>
              <Button
                className="btn-error"
                isPending={remove.isPending}
                onPress={() => remove.mutateAsync().then(close, () => {})}
              >
                {t("zoneRules.delete")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

/** Which zone each of the 20 latest orders would get under today's enabled rules. Read-only. */
function TestDialog() {
  const t = useTranslations();
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  const [open, setOpen] = useState(false);
  const result = useQuery({ ...orpc.zoneRules.test.queryOptions(), enabled: open, staleTime: 0 });

  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      <Button className="btn-outline">{t("zoneRules.test")}</Button>
      <Dialog title={t("zoneRules.testTitle")}>
        {(close) => (
          <>
            <p className="text-base-content/70">{t("zoneRules.testIntro")}</p>
            {result.isPending && <p>{t("common.loading")}</p>}
            {result.error && (
              <p role="alert" className="text-error">
                {errorMessage(result.error)}
              </p>
            )}
            {result.data && (
              <div className="max-h-[60vh] overflow-auto">
                <table className="table table-sm" aria-label={t("zoneRules.testTitle")}>
                  <thead>
                    <tr>
                      <th>{t("zoneRules.testOrder")}</th>
                      <th>{t("zoneRules.testCurrent")}</th>
                      <th>{t("zoneRules.testWouldGo")}</th>
                      <th>{t("zoneRules.testRule")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.data.length === 0 && (
                      <tr>
                        <td colSpan={4}>{t("zoneRules.testEmpty")}</td>
                      </tr>
                    )}
                    {result.data.map((row) => (
                      <tr key={row.orderId}>
                        <td>
                          <p className="font-medium">{row.number}</p>
                          <p className="text-xs text-base-content/70">
                            {format.dateTime(row.orderedAt, { dateStyle: "medium" })}
                          </p>
                        </td>
                        <td>{row.currentZoneName}</td>
                        <td className="font-medium">{row.zoneName}</td>
                        <td>{row.ruleName ?? t("zoneRules.testNoMatch")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("zoneRules.close")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
