import { useEffect } from "react"
import { Trans, useLingui } from "@lingui/react/macro"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { CalendarDays } from "lucide-react"
import type { DocNode } from "@audit/domain/docs/schema"
import type { ProjectId } from "@audit/domain/ids"
import { clockVars } from "@audit/editor/template-vars"
import { Button } from "@audit/ui/components/ui/button.tsx"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@audit/ui/components/ui/card.tsx"
import { Switch } from "@audit/ui/components/ui/switch.tsx"
import { callApi } from "../../lib/api.ts"
import { docHref, taskHref } from "../../lib/entity-links.ts"
import { myTasksQuery } from "../../lib/queries.ts"
import { ErrorMessage } from "../feedback.tsx"
import { useMe } from "../use-me.ts"

/** Today (`YYYY-MM-DD`) in the person's time zone. */
export const todayIn = (timezone: string) => clockVars(new Date(), timezone).date

const dailySettingKey = (projectId: ProjectId) => ["daily-notes", projectId] as const

export const dailySettingQuery = (projectId: ProjectId) => ({
  queryKey: dailySettingKey(projectId),
  queryFn: () => callApi((api) => api.docs.dailySetting({ params: { projectId } })),
})

/** Opens (creating it when needed) a daily note and navigates to it. */
export const useOpenDailyNote = () => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: {
      readonly date: string
      readonly projectId?: ProjectId | undefined
      readonly projectKey?: string | null | undefined
    }) =>
      callApi((api) =>
        api.docs.openDaily({
          payload: {
            date: input.date,
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          },
        }),
      ),
    onSuccess: async (doc, input) => {
      await queryClient.invalidateQueries({ queryKey: ["docs"] })
      await navigate({ href: docHref(doc.id, input.projectKey ?? null) })
    },
  })
}

/** `Ctrl/⌘ Shift D` anywhere opens today's personal daily note. */
export const DailyNoteShortcut = () => {
  const me = useMe()
  const open = useOpenDailyNote()
  const mutate = open.mutate
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return
      if (event.code !== "KeyD") return
      event.preventDefault()
      mutate({ date: todayIn(me.timezone) })
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [me.timezone, mutate])
  return null
}

/** Opens the daily note of `date`: the person's own, or the project's shared one. */
export const DailyNoteButton = ({
  date,
  projectId,
  projectKey,
  label,
}: {
  readonly date: string
  readonly projectId?: ProjectId | undefined
  readonly projectKey?: string | undefined
  readonly label: string
}) => {
  const open = useOpenDailyNote()
  return (
    <span className="inline-flex flex-col gap-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={open.isPending}
        onClick={() => open.mutate({ date, projectId, projectKey })}
      >
        <CalendarDays aria-hidden="true" />
        {label}
      </Button>
      {open.isError && <ErrorMessage error={open.error} />}
    </span>
  )
}

/** Tasks of the caller due on the note's day, in the person's time zone. */
export const dueOn = <T extends { readonly dueAt: Date | null }>(
  tasks: ReadonlyArray<T>,
  date: string,
  timezone: string,
): ReadonlyArray<T> =>
  tasks.filter((task) => task.dueAt !== null && clockVars(task.dueAt, timezone).date === date)

/** On a daily note: the day in the calendar and the caller's tasks due that day. */
export const DailyNotePanel = ({ doc }: { readonly doc: DocNode }) => {
  const { t } = useLingui()
  const me = useMe()
  const tasks = useQuery(myTasksQuery)
  if (doc.dailyDate === null) return null
  const due = dueOn(tasks.data ?? [], doc.dailyDate, me.timezone)
  return (
    <section
      aria-label={t`This day`}
      className="space-y-2 rounded-md border px-3 py-2 text-sm print:hidden"
    >
      <Link to="/calendar" search={{ date: doc.dailyDate }} className="text-link">
        <Trans>Open {doc.dailyDate} in the calendar</Trans>
      </Link>
      <h2 className="text-xs font-medium uppercase text-muted-foreground">
        <Trans>Your tasks due this day</Trans>
      </h2>
      {tasks.isError ? (
        <ErrorMessage error={tasks.error} />
      ) : due.length === 0 ? (
        <p className="text-muted-foreground">
          <Trans>Nothing due.</Trans>
        </p>
      ) : (
        <ul className="space-y-1">
          {due.map((task) => (
            <li key={task.id}>
              <Link to={taskHref(task.projectKey, task.key.slice(task.key.lastIndexOf("-") + 1))}>
                <span className="text-muted-foreground">{task.key}</span> {task.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** Project setting: keep a shared daily note, visible to everyone with project access. */
export const DailyNotesSection = ({ projectId }: { readonly projectId: ProjectId }) => {
  const queryClient = useQueryClient()
  const setting = useQuery(dailySettingQuery(projectId))
  const change = useMutation({
    mutationFn: (enabled: boolean) =>
      callApi((api) => api.docs.setDailySetting({ params: { projectId }, payload: { enabled } })),
    onSuccess: (next) => queryClient.setQueryData(dailySettingKey(projectId), next),
  })
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Trans>Daily notes</Trans>
        </CardTitle>
        <CardDescription>
          <Trans>
            A shared note for each day, in the project's Daily notes folder, visible to everyone
            with access to the project. Personal daily notes stay private either way.
          </Trans>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="flex items-center gap-3 text-sm">
          <Switch
            id="project-daily-notes"
            checked={setting.data?.enabled ?? false}
            disabled={setting.isPending || change.isPending}
            onCheckedChange={(enabled) => change.mutate(enabled)}
          />
          <label htmlFor="project-daily-notes">
            <Trans>Keep a shared project daily note</Trans>
          </label>
        </div>
        {(setting.isError || change.isError) && (
          <ErrorMessage error={setting.error ?? change.error} />
        )}
      </CardContent>
    </Card>
  )
}
