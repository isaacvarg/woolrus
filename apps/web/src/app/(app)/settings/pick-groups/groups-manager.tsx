"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  PickGroup,
  PickGroupFilter,
  PickGroupItemTypes,
  PickGroupMatch,
} from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Radio, RadioGroup, SelectField, Switch, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

type FilterType = PickGroupFilter["type"];
const filterTypes: FilterType[] = ["nameContains", "skuContains", "itemType"];
const MAX_FILTERS = 10;
const matches: PickGroupMatch[] = ["any", "all"];
const matchLabel = { any: "matchAny", all: "matchAll" } as const;

/** One dialog row: the text and the item type both kept, so switching type keeps what was typed. */
type FilterRow = { key: string; type: FilterType; value: string; itemTypeId: string };

const newRow = (): FilterRow => ({
  key: randomUUID(),
  type: "nameContains",
  value: "",
  itemTypeId: "",
});

function toRow(filter: PickGroupFilter): FilterRow {
  return filter.type === "itemType"
    ? { ...newRow(), type: "itemType", itemTypeId: filter.lumexiaItemTypeId }
    : { ...newRow(), type: filter.type, value: filter.value };
}

function toFilter(row: FilterRow): PickGroupFilter {
  return row.type === "itemType"
    ? { type: "itemType", lumexiaItemTypeId: row.itemTypeId }
    : { type: row.type, value: row.value };
}

/** Groups and settings are read by the Pending queue too, so both refetch after a change. */
function useInvalidate() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.pickGroups.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.settings.key() }),
      // The Pending queue's group cards, so they show the change on the way back.
      queryClient.invalidateQueries({ queryKey: orpc.pickBatches.key() }),
    ]);
}

/** A type's label: Lumexia's name, or the id when Lumexia couldn't name it. */
function useTypeLabel(types: PickGroupItemTypes | undefined) {
  const t = useTranslations("pickGroups");
  return (id: string) => {
    const type = types?.types.find((candidate) => candidate.id === id);
    if (type?.removed) {
      return type.name
        ? t("removedType", { name: type.name })
        : t("removedTypeUnnamed", { id: id.slice(0, 8) });
    }
    return type?.name ?? t("unnamedType", { id: id.slice(0, 8) });
  };
}

/** Settings → Pick groups (SPEC-picking A2, A3): groups in order, then the catch-all. */
export function GroupsManager() {
  const t = useTranslations("pickGroups");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const list = useQuery(orpc.pickGroups.list.queryOptions());
  const types = useQuery(orpc.pickGroups.itemTypes.queryOptions());
  const typeLabel = useTypeLabel(types.data);

  const move = useMutation({
    mutationFn: (input: { id: string; direction: "up" | "down" }) => client.pickGroups.move(input),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });

  if (list.isPending) return <p>{tc("loading")}</p>;
  if (list.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(list.error)}
      </p>
    );
  }
  const groups = list.data.groups;

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div className="flex justify-end">
          <GroupDialog types={types.data} />
        </div>
        <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
          <table className="table" aria-label={t("title")}>
            <thead>
              <tr>
                <th>{t("group")}</th>
                <th>
                  <span className="sr-only">{t("actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.length === 0 && (
                <tr>
                  <td colSpan={2}>{t("empty")}</td>
                </tr>
              )}
              {groups.map((group, index) => (
                <tr key={group.id} data-testid="pick-group-row">
                  <td className="break-words">
                    <p className="font-medium">{group.name}</p>
                    <ul className="mt-1 flex flex-wrap gap-1" aria-label={t("filters")}>
                      {group.match === "all" && (
                        <li className="badge badge-primary badge-outline h-auto py-1">
                          {t("onlyChip")}
                        </li>
                      )}
                      {group.filters.map((filter, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: filters have no id and may repeat
                        <li key={i} className="badge badge-ghost h-auto py-1">
                          {filter.type === "itemType"
                            ? t("chip.itemType", { name: typeLabel(filter.lumexiaItemTypeId) })
                            : t(`chip.${filter.type}`, { value: filter.value })}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td>
                    <div className="flex justify-end gap-1">
                      <Button
                        className="btn-ghost btn-square"
                        aria-label={t("moveUp", { name: group.name })}
                        isDisabled={index === 0 || move.isPending}
                        onPress={() => move.mutate({ id: group.id, direction: "up" })}
                      >
                        ↑
                      </Button>
                      <Button
                        className="btn-ghost btn-square"
                        aria-label={t("moveDown", { name: group.name })}
                        isDisabled={index === groups.length - 1 || move.isPending}
                        onPress={() => move.mutate({ id: group.id, direction: "down" })}
                      >
                        ↓
                      </Button>
                      <GroupDialog group={group} types={types.data} />
                      <DeleteDialog group={group} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <CatchAll
        key={list.data.catchAllName ?? ""}
        name={list.data.catchAllName}
        allowMultiple={list.data.allowMultiple}
      />
    </div>
  );
}

/** The catch-all isn't a row: its rename field and the several-groups switch are settings. */
function CatchAll({ name, allowMultiple }: { name: string | null; allowMultiple: boolean }) {
  const t = useTranslations("pickGroups");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidate();
  const [value, setValue] = useState(name ?? "");

  const rename = useMutation({
    mutationFn: (next: string) =>
      client.settings.update({ pickGroupCatchAllName: next.trim() === "" ? null : next }),
    onSuccess: () => toast.success(t("catchAllSaved")),
    onSettled: invalidate,
  });
  const toggle = useMutation({
    mutationFn: (on: boolean) => client.settings.update({ pickGroupsAllowMultiple: on }),
    onSuccess: (settings) =>
      toast.success(t(settings.pickGroupsAllowMultiple ? "allowMultipleOn" : "allowMultipleOff")),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });

  return (
    <section
      className="space-y-2 rounded-box bg-base-100 p-4 shadow-sm"
      aria-labelledby="catch-all-heading"
    >
      <h2 id="catch-all-heading" className="text-lg font-semibold">
        {t("catchAll")}
      </h2>
      <p className="text-sm text-base-content/70">{t("catchAllHint")}</p>
      <Form
        className="flex flex-wrap items-end gap-2"
        validationErrors={fieldErrors(rename.error)}
        onSubmit={(event) => {
          event.preventDefault();
          rename.mutate(value);
        }}
      >
        <div className="min-w-64 flex-1">
          <TextField
            label={t("catchAllName")}
            name="pickGroupCatchAllName"
            maxLength={60}
            placeholder={t("catchAllDefault")}
            value={value}
            onChange={setValue}
          />
        </div>
        <Button type="submit" className="mb-1" isPending={rename.isPending}>
          {tc("save")}
        </Button>
      </Form>
      {rename.error && !fieldErrors(rename.error).pickGroupCatchAllName && (
        <p role="alert" className="text-error">
          {errorMessage(rename.error)}
        </p>
      )}
      <Switch
        isSelected={allowMultiple}
        isDisabled={toggle.isPending}
        onChange={(on) => toggle.mutate(on)}
      >
        {t("allowMultiple")}
      </Switch>
      <p className="text-sm text-base-content/70">{t("allowMultipleHelp")}</p>
    </section>
  );
}

/**
 * Add (no `group`) or edit a group: a name, 1–10 filter rows and which orders it takes (A3). New
 * groups go last and start on "Any of these items".
 */
function GroupDialog({ group, types }: { group?: PickGroup; types?: PickGroupItemTypes }) {
  const t = useTranslations("pickGroups");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidate();
  const typeLabel = useTypeLabel(types);
  const initial = () => ({
    name: group?.name ?? "",
    rows: group ? group.filters.map(toRow) : [newRow()],
    match: group?.match ?? ("any" as PickGroupMatch),
  });
  const [form, setForm] = useState(initial);
  // One key per dialog opening: a retried submission can't create two groups.
  const [idempotencyKey, setIdempotencyKey] = useState(() => randomUUID());

  const editRow = (key: string, patch: Partial<FilterRow>) =>
    setForm((current) => ({
      ...current,
      rows: current.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    }));

  const save = useMutation({
    mutationFn: () => {
      const fields = { name: form.name, filters: form.rows.map(toFilter), match: form.match };
      return group
        ? client.pickGroups.update({ id: group.id, ...fields })
        : client.pickGroups.create({ idempotencyKey, ...fields });
    },
    onSuccess: (saved) => toast.success(t(group ? "updated" : "created", { name: saved.name })),
    onSettled: invalidate,
  });

  // Lumexia's types, plus any this group already uses that the list doesn't name.
  const typeOptions = (current: string) => {
    const ids = (types?.types ?? []).filter((type) => !type.removed).map((type) => type.id);
    if (current && !ids.includes(current)) ids.push(current);
    return ids.map((id) => ({ id, label: typeLabel(id) }));
  };
  const title = group ? t("editGroup", { name: group.name }) : t("add");

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(initial());
        setIdempotencyKey(randomUUID());
        save.reset();
      }}
    >
      {group ? (
        <Button className="btn-ghost btn-sm" aria-label={title}>
          {t("edit")}
        </Button>
      ) : (
        <Button>{t("add")}</Button>
      )}
      <Dialog title={title}>
        {(close) => (
          <Form
            className="space-y-2"
            validationErrors={fieldErrors(save.error)}
            onSubmit={(event) => {
              event.preventDefault();
              save.mutateAsync().then(close, () => {});
            }}
          >
            <TextField
              label={t("name")}
              name="name"
              isRequired
              maxLength={60}
              value={form.name}
              onChange={(name) => setForm((current) => ({ ...current, name }))}
              autoFocus
            />
            <fieldset className="space-y-2">
              <legend className="fieldset-legend">{t("filters")}</legend>
              <p className="text-sm text-base-content/70">{t("filtersHint")}</p>
              {types?.readOnly && (
                <p role="note" className="text-sm text-warning">
                  {t("typesReadOnly")}
                </p>
              )}
              {types &&
                !types.readOnly &&
                !types.types.some((type) => !type.removed) &&
                form.rows.some((row) => row.type === "itemType") && (
                  <p role="note" className="text-sm text-base-content/70">
                    {t("noTypes")}
                  </p>
                )}
              {form.rows.map((row, index) => (
                <div
                  key={row.key}
                  className="grid items-end gap-x-2 sm:grid-cols-[12rem_1fr_auto]"
                  data-testid="pick-group-filter"
                >
                  <SelectField
                    label={t("filterType", { number: index + 1 })}
                    selectedKey={row.type}
                    onSelectionChange={(type) => editRow(row.key, { type: type as FilterType })}
                    // No new item type filter while Lumexia can't list the types to choose from.
                    options={filterTypes
                      .filter(
                        (type) =>
                          type !== "itemType" || !types?.readOnly || row.type === "itemType",
                      )
                      .map((type) => ({ id: type, label: t(`types.${type}`) }))}
                  />
                  {row.type === "itemType" ? (
                    <SelectField
                      label={t("filterItemType", { number: index + 1 })}
                      name={`filters.${index}.lumexiaItemTypeId`}
                      isRequired
                      isDisabled={!types || types.readOnly}
                      placeholder={t("chooseType")}
                      selectedKey={row.itemTypeId || null}
                      onSelectionChange={(id) =>
                        editRow(row.key, { itemTypeId: id ? String(id) : "" })
                      }
                      options={typeOptions(row.itemTypeId)}
                    />
                  ) : (
                    <TextField
                      label={t("filterValue", { number: index + 1 })}
                      name={`filters.${index}.value`}
                      isRequired
                      maxLength={200}
                      value={row.value}
                      onChange={(value) => editRow(row.key, { value })}
                    />
                  )}
                  <Button
                    className="btn-ghost btn-square mb-1"
                    aria-label={t("removeFilter", { number: index + 1 })}
                    isDisabled={form.rows.length === 1}
                    onPress={() =>
                      setForm((current) => ({
                        ...current,
                        rows: current.rows.filter((other) => other.key !== row.key),
                      }))
                    }
                  >
                    ✕
                  </Button>
                </div>
              ))}
              <Button
                className="btn-ghost btn-sm"
                isDisabled={form.rows.length >= MAX_FILTERS}
                onPress={() =>
                  setForm((current) => ({ ...current, rows: [...current.rows, newRow()] }))
                }
              >
                {t("addFilter")}
              </Button>
            </fieldset>
            <RadioGroup
              label={t("match")}
              name="match"
              value={form.match}
              onChange={(match) =>
                setForm((current) => ({ ...current, match: match as PickGroupMatch }))
              }
            >
              {matches.map((match) => (
                <Radio key={match} value={match}>
                  <span>
                    <span className="block">{t(matchLabel[match])}</span>
                    <span className="block text-sm text-base-content/70">
                      {t(`${matchLabel[match]}Help`)}
                    </span>
                  </span>
                </Radio>
              ))}
            </RadioGroup>
            {save.error && (
              <p role="alert" className="text-error">
                {errorMessage(save.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {tc("cancel")}
              </Button>
              <Button type="submit" isPending={save.isPending}>
                {tc("save")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

function DeleteDialog({ group }: { group: PickGroup }) {
  const t = useTranslations("pickGroups");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const remove = useMutation({
    mutationFn: () => client.pickGroups.delete({ id: group.id }),
    onSuccess: () => toast.success(t("deleted", { name: group.name })),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });

  return (
    <DialogTrigger>
      <Button
        className="btn-ghost btn-sm text-error"
        aria-label={t("deleteGroup", { name: group.name })}
      >
        {t("delete")}
      </Button>
      <Dialog title={t("deleteGroup", { name: group.name })}>
        {(close) => (
          <>
            <p>{t("deleteBody")}</p>
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {tc("cancel")}
              </Button>
              <Button
                className="btn-error"
                isPending={remove.isPending}
                onPress={() => remove.mutateAsync().then(close, () => {})}
              >
                {t("delete")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
