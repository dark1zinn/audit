import { useState } from "react"
import { Trans, useLingui } from "@lingui/react/macro"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { X } from "lucide-react"
import type {
  DocNode,
  DocProperties,
  DocPropertyType,
  DocPropertyValue,
} from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import { clockVars } from "@audit/editor/template-vars"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { Input } from "@audit/ui/components/ui/input.tsx"
import { callApi } from "../../lib/api.ts"
import { quickFindQuery } from "../../lib/search.ts"
import { ErrorMessage } from "../feedback.tsx"
import { docKeys, entityRefQuery, invalidateDoc } from "./queries.ts"

const TYPES: ReadonlyArray<DocPropertyType> = ["text", "number", "date", "checkbox", "list", "link"]

/** The empty value a new property of `type` starts with. */
export const emptyValue = (type: DocPropertyType, today: string): DocPropertyValue | null => {
  switch (type) {
    case "text":
      return { type, value: "" }
    case "number":
      return { type, value: 0 }
    case "date":
      return { type, value: today }
    case "checkbox":
      return { type, value: false }
    case "list":
      return { type, value: [] }
    case "link":
      return null
  }
}

/** Splits a comma-separated list, trimming items and dropping empty ones. */
export const parseList = (text: string): ReadonlyArray<string> =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")

const LinkTitle = ({ id }: { readonly id: EntityId }) => {
  const { t } = useLingui()
  const ref = useQuery(entityRefQuery(id))
  if (ref.data === undefined) return <span className="text-muted-foreground">…</span>
  if (ref.data === null || ref.data.restricted) return <span>{t`Restricted item`}</span>
  return <span>{ref.data.title || t`Untitled`}</span>
}

/** Picks an entity for a link property from quick-find matches. */
const LinkPicker = ({
  label,
  onPick,
}: {
  readonly label: string
  readonly onPick: (id: EntityId) => void
}) => {
  const { t } = useLingui()
  const [q, setQ] = useState("")
  const hits = useQuery({ ...quickFindQuery(q.trim()), enabled: q.trim() !== "" })
  return (
    <div className="space-y-1">
      <Input
        aria-label={label}
        placeholder={t`Search to link…`}
        value={q}
        onChange={(event) => setQ(event.target.value)}
        className="h-8"
      />
      {(hits.data ?? []).length > 0 && (
        <ul className="max-h-40 overflow-y-auto rounded-md border text-sm">
          {(hits.data ?? []).slice(0, 8).map((hit) => (
            <li key={hit.entityId}>
              <button
                type="button"
                className="w-full px-2 py-1 text-start hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                onClick={() => {
                  onPick(hit.entityId)
                  setQ("")
                }}
              >
                {hit.title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * Typed properties of a doc (text, number, date, checkbox, list, link), Obsidian style. Every
 * change saves the whole set through `doc.properties`; read-only for viewers.
 */
export const TypedProperties = ({
  doc,
  canWrite,
  timezone,
}: {
  readonly doc: DocNode
  readonly canWrite: boolean
  /** The person's time zone: a new date property starts on their today. */
  readonly timezone: string
}) => {
  const { t } = useLingui()
  const queryClient = useQueryClient()
  const [name, setName] = useState("")
  const [type, setType] = useState<DocPropertyType>("text")
  const [listDrafts, setListDrafts] = useState<Readonly<Record<string, string>>>({})
  const save = useMutation({
    mutationFn: (properties: DocProperties) =>
      callApi((api) =>
        api.docs.setProperties({ params: { docId: doc.id }, payload: { properties } }),
      ),
    onSuccess: (next) => {
      queryClient.setQueryData(docKeys.doc(doc.id), (prev: object | undefined) =>
        prev === undefined ? prev : { ...prev, ...next },
      )
      void invalidateDoc(queryClient, doc.id)
    },
  })
  const properties =
    save.isPending && save.variables !== undefined ? save.variables : doc.properties
  const put = (key: string, value: DocPropertyValue) => save.mutate({ ...properties, [key]: value })
  const remove = (key: string) =>
    save.mutate(Object.fromEntries(Object.entries(properties).filter(([other]) => other !== key)))
  const typeLabels: Record<DocPropertyType, string> = {
    text: t`Text`,
    number: t`Number`,
    date: t`Date`,
    checkbox: t`Checkbox`,
    list: t`List`,
    link: t`Link`,
  }
  const entries = Object.entries(properties)
  const newName = name.trim()

  return (
    <section aria-label={t`Properties`} className="space-y-2 text-sm">
      {entries.length === 0 && !canWrite ? null : (
        <dl className="grid grid-cols-[minmax(6rem,10rem)_1fr_auto] items-center gap-x-3 gap-y-2">
          {entries.map(([key, property]) => {
            const label = t`${key} (${typeLabels[property.type]})`
            return (
              <div key={key} className="contents">
                <dt className="truncate text-muted-foreground" title={key}>
                  {key}
                </dt>
                <dd className="min-w-0">
                  {property.type === "text" && (
                    <Input
                      aria-label={label}
                      defaultValue={property.value}
                      disabled={!canWrite}
                      className="h-8"
                      onBlur={(event) => {
                        if (event.target.value !== property.value)
                          put(key, { type: "text", value: event.target.value })
                      }}
                    />
                  )}
                  {property.type === "number" && (
                    <Input
                      aria-label={label}
                      type="number"
                      defaultValue={property.value}
                      disabled={!canWrite}
                      className="h-8"
                      onBlur={(event) => {
                        const value = Number(event.target.value)
                        if (Number.isFinite(value) && value !== property.value)
                          put(key, { type: "number", value })
                      }}
                    />
                  )}
                  {property.type === "date" && (
                    <Input
                      aria-label={label}
                      type="date"
                      value={property.value}
                      disabled={!canWrite}
                      className="h-8"
                      onChange={(event) => {
                        if (event.target.value !== "")
                          put(key, { type: "date", value: event.target.value })
                      }}
                    />
                  )}
                  {property.type === "checkbox" && (
                    <input
                      aria-label={label}
                      type="checkbox"
                      checked={property.value}
                      disabled={!canWrite}
                      className="size-4"
                      onChange={(event) =>
                        put(key, { type: "checkbox", value: event.target.checked })
                      }
                    />
                  )}
                  {property.type === "list" && (
                    <Input
                      aria-label={label}
                      value={listDrafts[key] ?? property.value.join(", ")}
                      disabled={!canWrite}
                      className="h-8"
                      onChange={(event) =>
                        setListDrafts({ ...listDrafts, [key]: event.target.value })
                      }
                      onBlur={(event) => {
                        put(key, { type: "list", value: parseList(event.target.value) })
                        setListDrafts(
                          Object.fromEntries(
                            Object.entries(listDrafts).filter(([other]) => other !== key),
                          ),
                        )
                      }}
                    />
                  )}
                  {property.type === "link" && (
                    <div className="space-y-1">
                      <LinkTitle id={property.value} />
                      {canWrite && (
                        <LinkPicker
                          label={label}
                          onPick={(id) => put(key, { type: "link", value: id })}
                        />
                      )}
                    </div>
                  )}
                </dd>
                {canWrite ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t`Remove ${key}`}
                    onClick={() => remove(key)}
                  >
                    <X aria-hidden="true" />
                  </Button>
                ) : (
                  <span />
                )}
              </div>
            )
          })}
        </dl>
      )}
      {canWrite && (
        <div className="flex flex-wrap items-end gap-2">
          <Input
            aria-label={t`New property name`}
            placeholder={t`Add a property`}
            value={name}
            maxLength={64}
            className="h-8 w-40"
            onChange={(event) => setName(event.target.value)}
          />
          <select
            aria-label={t`New property type`}
            value={type}
            onChange={(event) => setType(event.target.value as DocPropertyType)}
            className="h-8 rounded-md border bg-transparent px-2"
          >
            {TYPES.map((option) => (
              <option key={option} value={option}>
                {typeLabels[option]}
              </option>
            ))}
          </select>
          {type === "link" ? (
            <LinkPicker
              label={t`Link the new property to`}
              onPick={(id) => {
                if (newName === "" || newName in properties) return
                put(newName, { type: "link", value: id })
                setName("")
              }}
            />
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={newName === "" || newName in properties}
              onClick={() => {
                const value = emptyValue(type, clockVars(new Date(), timezone).date)
                if (value === null) return
                put(newName, value)
                setName("")
              }}
            >
              <Trans>Add</Trans>
            </Button>
          )}
        </div>
      )}
      {save.isError && <ErrorMessage error={save.error} />}
    </section>
  )
}
