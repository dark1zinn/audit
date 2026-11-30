import { t as tMacro } from "@lingui/core/macro"
import { Trans, useLingui } from "@lingui/react/macro"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import { useState } from "react"
import type { Member } from "@audit/domain/identity/schema"
import type { WorkspaceRole } from "@audit/domain/roles"
import { Badge } from "@audit/ui/components/ui/badge.tsx"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { Card, CardContent } from "@audit/ui/components/ui/card.tsx"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@audit/ui/components/ui/dialog.tsx"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@audit/ui/components/ui/select.tsx"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@audit/ui/components/ui/table.tsx"
import { EntityActionsButton, EntityContextMenu } from "../components/actions/entity-menu.tsx"
import { useChangeMemberRole } from "../components/actions/member-actions.ts"
import { FileText, Hash } from "lucide-react"
import { EmptyState, ErrorMessage, LoadingRows, PageHeader } from "../components/feedback.tsx"
import { fieldWidth } from "../components/form.tsx"
import { callApi } from "../lib/api.ts"
import { membersQuery, keys } from "../lib/queries.ts"

export const Route = createFileRoute("/_app/admin/members")({
  staticData: { crumb: () => ({ label: tMacro`Members` }) },
  component: MembersPage,
})

const assignableRoles = ["admin", "member", "guest"] as const

function MembersPage() {
  const { t } = useLingui()
  const members = useQuery(membersQuery)
  const [resetLink, setResetLink] = useState<string | null>(null)
  const changeRole = useChangeMemberRole()
  const [channelPickerFor, setChannelPickerFor] = useState<Member | null>(null)
  const [notesPickerFor, setNotesPickerFor] = useState<Member | null>(null)

  const roleLabel = (role: WorkspaceRole) => {
    switch (role) {
      case "owner":
        return t`Owner`
      case "admin":
        return t`Admin`
      case "member":
        return t`Member`
      case "guest":
        return t`Guest`
    }
  }

  return (
    <>
      <PageHeader title={t`Members`} description={t`People in this workspace and their access.`} />
      {resetLink !== null && (
        <Card className="mb-4">
          <CardContent className="space-y-2 pt-6">
            <p className="text-sm font-medium">
              <Trans>Password reset link (share it privately)</Trans>
            </p>
            <code className="block break-all font-mono text-xs">{resetLink}</code>
            <Button variant="outline" size="sm" onClick={() => setResetLink(null)}>
              <Trans>Dismiss</Trans>
            </Button>
          </CardContent>
        </Card>
      )}
      <PendingSignups />
      {members.isPending && <LoadingRows />}
      {members.isError && <ErrorMessage error={members.error} />}
      {members.data !== undefined && (
        <div className="overflow-x-auto rounded-md border">
          <Table className="max-sm:block">
            <TableHeader className="max-sm:hidden">
              <TableRow>
                <TableHead>
                  <Trans>Name</Trans>
                </TableHead>
                <TableHead>
                  <Trans>Role</Trans>
                </TableHead>
                <TableHead className="hidden whitespace-nowrap xl:table-cell">
                  <Trans>Two-factor</Trans>
                </TableHead>
                <TableHead className="hidden sm:table-cell">
                  <Trans>Status</Trans>
                </TableHead>
                <TableHead className="sticky end-0 bg-background text-right">
                  <span className="sr-only">
                    <Trans>Actions</Trans>
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="max-sm:block">
              {members.data.map((member: Member) => {
                const owner = member.role === "owner"
                return (
                  <EntityContextMenu
                    key={member.userId}
                    target={{
                      kind: "member",
                      member,
                      onOpenChannel: () => setChannelPickerFor(member),
                      onOpenNotes: () => setNotesPickerFor(member),
                      onResetLink: setResetLink,
                    }}
                  >
                    <TableRow className="max-sm:block max-sm:border-b max-sm:py-2">
                      <TableCell className="max-sm:block max-sm:whitespace-normal max-sm:px-3 max-sm:pt-1">
                        <div className="font-medium">{member.displayName}</div>
                        <div className="text-xs text-muted-foreground">{member.email}</div>
                        <Badge
                          variant={member.twoFactorEnabled ? "default" : "outline"}
                          className="mt-1 xl:hidden"
                        >
                          {member.twoFactorEnabled ? t`2FA on` : t`2FA off`}
                        </Badge>
                        <div className="text-xs text-muted-foreground sm:hidden">
                          {member.deactivatedAt === null ? t`Active` : t`Deactivated`}
                        </div>
                      </TableCell>
                      <TableCell className="max-sm:block max-sm:whitespace-normal max-sm:px-3 max-sm:py-1">
                        {owner ? (
                          roleLabel(member.role)
                        ) : (
                          <Select
                            value={member.role}
                            onValueChange={(value) => {
                              const role = assignableRoles.find((candidate) => candidate === value)
                              if (role !== undefined) changeRole(member.userId, role)
                            }}
                          >
                            <SelectTrigger
                              aria-label={t`Role for ${member.displayName}`}
                              className={`${fieldWidth.xs} max-sm:h-11`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="admin">{roleLabel("admin")}</SelectItem>
                              <SelectItem value="member">{roleLabel("member")}</SelectItem>
                              <SelectItem value="guest">{roleLabel("guest")}</SelectItem>
                            </SelectContent>
                          </Select>
                        )}
                      </TableCell>
                      <TableCell className="hidden xl:table-cell">
                        <Badge variant={member.twoFactorEnabled ? "default" : "outline"}>
                          {member.twoFactorEnabled ? t`On` : t`Off`}
                        </Badge>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        {member.deactivatedAt === null ? (
                          <Trans>Active</Trans>
                        ) : (
                          <Badge variant="secondary">
                            <Trans>Deactivated</Trans>
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="sticky end-0 bg-background text-right max-sm:block max-sm:px-3 max-sm:py-1">
                        {!owner && (
                          <div className="max-sm:[&_button]:size-11">
                            <EntityActionsButton
                              target={{
                                kind: "member",
                                member,
                                onOpenChannel: () => setChannelPickerFor(member),
                                onOpenNotes: () => setNotesPickerFor(member),
                                onResetLink: setResetLink,
                              }}
                              label={t`Actions for ${member.displayName}`}
                            />
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  </EntityContextMenu>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {channelPickerFor !== null && (
        <ChannelPicker member={channelPickerFor} onClose={() => setChannelPickerFor(null)} />
      )}
      {notesPickerFor !== null && (
        <NotesPicker member={notesPickerFor} onClose={() => setNotesPickerFor(null)} />
      )}
    </>
  )
}

/**
 * Sign-ups waiting for an admin (only when the server sends no mail). Approving opens the account;
 * rejecting drops the request. Shown only while there is something to decide.
 */
function PendingSignups() {
  const queryClient = useQueryClient()
  const pending = useQuery({
    queryKey: ["admin", "signups"],
    queryFn: () => callApi((api) => api.admin.pendingSignups()),
  })
  const decide = useMutation({
    mutationFn: async ({ id, approve }: { readonly id: string; readonly approve: boolean }) => {
      if (!approve) {
        await callApi((api) => api.admin.rejectSignup({ params: { id } }))
        return null
      }
      const { url } = await callApi((api) => api.admin.approveSignup({ params: { id } }))
      return url
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin", "signups"] })
      await queryClient.invalidateQueries({ queryKey: keys.members })
    },
  })
  const approvedLink = typeof decide.data === "string" ? decide.data : null
  const requests = pending.data ?? []

  if (pending.isError) return <ErrorMessage error={pending.error} />
  // Approving the last request empties the list; the link must stay on screen until the admin copies it.
  if (requests.length === 0 && approvedLink === null) return null
  return (
    <div className="mb-4 space-y-2">
      {requests.length > 0 && (
        <h2 className="text-sm font-medium">
          <Trans>Pending sign-ups</Trans>
        </h2>
      )}
      {decide.error !== null && <ErrorMessage error={decide.error} />}
      {approvedLink !== null && (
        <div className="flex items-center gap-2 rounded-md border p-3 text-sm">
          <span className="min-w-0 flex-1 truncate font-mono">{approvedLink}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigator.clipboard.writeText(approvedLink)}
          >
            <Trans>Copy invite link</Trans>
          </Button>
        </div>
      )}
      {requests.length > 0 && (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <Trans>Name</Trans>
                </TableHead>
                <TableHead>
                  <Trans>Email</Trans>
                </TableHead>
                <TableHead>
                  <Trans>Requested</Trans>
                </TableHead>
                <TableHead className="text-right">
                  <span className="sr-only">
                    <Trans>Actions</Trans>
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {requests.map((request) => (
                <TableRow key={request.id}>
                  <TableCell>{request.name}</TableCell>
                  <TableCell>{request.email}</TableCell>
                  <TableCell>{request.requestedAt.toLocaleString()}</TableCell>
                  <TableCell className="space-x-2 text-right">
                    <Button
                      size="sm"
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id: request.id, approve: true })}
                    >
                      <Trans>Approve</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id: request.id, approve: false })}
                    >
                      <Trans>Reject</Trans>
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

/**
 * Lists the member's private channels, exactly what the admin read path opens; DMs and group DMs
 * are never listed. Opening one shows it in admin read-only mode.
 */
function ChannelPicker({
  member,
  onClose,
}: {
  readonly member: Member
  readonly onClose: () => void
}) {
  const { t } = useLingui()
  const channels = useQuery({
    queryKey: ["admin", "member-channels", member.userId],
    queryFn: () =>
      callApi((api) => api.chat.adminMemberChannels({ params: { userId: member.userId } })),
  })
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Private channels</Trans>
          </DialogTitle>
          <DialogDescription>
            {t`Private channels that ${member.displayName} belongs to. Opening one is read-only and recorded in the audit log. Direct messages stay private.`}
          </DialogDescription>
        </DialogHeader>
        {channels.isPending && <LoadingRows rows={2} />}
        {channels.isError && <ErrorMessage error={channels.error} />}
        {channels.data !== undefined && channels.data.length === 0 && (
          <EmptyState icon={Hash} title={t`No private channels.`} />
        )}
        {channels.data !== undefined && channels.data.length > 0 && (
          <ul className="grid gap-1">
            {channels.data.map((channel) => (
              <li key={channel.id}>
                <Link
                  to="/admin/channels/$channelId"
                  params={{ channelId: channel.id }}
                  onClick={onClose}
                  className="block rounded-md px-3 py-2 text-sm hover:bg-accent"
                >
                  {channel.name}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * Lists the member's personal notes (daily notes), exactly what the admin read path opens. The
 * listing is recorded; opening a note shows it read-only and is recorded too.
 */
function NotesPicker({
  member,
  onClose,
}: {
  readonly member: Member
  readonly onClose: () => void
}) {
  const { t } = useLingui()
  const notes = useQuery({
    queryKey: ["admin", "member-docs", member.userId],
    queryFn: () =>
      callApi((api) => api.docs.adminMemberDocs({ params: { userId: member.userId } })),
  })
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Personal notes</Trans>
          </DialogTitle>
          <DialogDescription>
            {t`Daily notes that ${member.displayName} keeps privately. Opening one is read-only and recorded in the audit log.`}
          </DialogDescription>
        </DialogHeader>
        {notes.isPending && <LoadingRows rows={2} />}
        {notes.isError && <ErrorMessage error={notes.error} />}
        {notes.data !== undefined && notes.data.length === 0 && (
          <EmptyState icon={FileText} title={t`No personal notes.`} />
        )}
        {notes.data !== undefined && notes.data.length > 0 && (
          <ul className="grid max-h-96 gap-1 overflow-y-auto">
            {notes.data.map((note) => (
              <li key={note.id}>
                <Link
                  to="/admin/docs/$docId"
                  params={{ docId: note.id }}
                  onClick={onClose}
                  className="block rounded-md px-3 py-2 text-sm hover:bg-accent"
                >
                  {note.title || t`Untitled`}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}
