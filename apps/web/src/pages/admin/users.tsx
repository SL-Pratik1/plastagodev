import {
  ROLE_LABELS,
  USER_STATUS_LABELS,
  USER_STATUSES,
  isOfficeRole,
  type UserListItem,
} from '@plastago/shared';
import {
  Button,
  Card,
  ConfirmDialog,
  Menu,
  MenuItem,
  MenuSeparator,
  Pagination,
  Tabs,
  TabsList,
  TabsTrigger,
  useToast,
} from '@plastago/ui';
import {
  BanIcon,
  CheckIcon,
  KeyRoundIcon,
  MoreHorizontalIcon,
  SendIcon,
  UserPlusIcon,
  UsersIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { DataTable } from '@/components/data-table/data-table';
import { DataTableToolbar } from '@/components/data-table/data-table-toolbar';
import type { DataTableColumn, FilterDefinition } from '@/components/data-table/types';
import { useListQuery } from '@/components/data-table/use-list-query';
import { UserStatusBadge } from '@/components/domain-badges';
import { PageHeader } from '@/components/page-header';
import { useAuth } from '@/features/auth/auth-context';
import { UserFormDialog } from '@/features/users/components/user-form-dialog';
import { CUSTOMER_ROLES, assignableRoles, isCustomerRole } from '@/features/users/roles';
import { useAccountOptions } from '@/features/lookups/queries';
import {
  useResendInvite,
  useSendPasswordLink,
  useSetUserStatus,
  useUser,
  useUserList,
} from '@/features/users/queries';
import { describeError } from '@/lib/error-message';
import { formatDateTime, formatMobile } from '@/lib/format';

/**
 * Users & access (M1.5 · W1, W2, W16).
 *
 * ── Worth flagging ────────────────────────────────────────────────────────
 * §13.2's ~22-screen admin inventory does not itemise a users screen, yet W2
 * ("Manage user accounts") and W16 ("Configure user permissions") are both IN,
 * and §9 commits to session management, device registration for drivers and an
 * audit of all logins. So this screen is required by the scope even though the
 * screen list omits it — raised rather than silently built or silently skipped.
 *
 * ── No delete ─────────────────────────────────────────────────────────────
 * Suspend, never remove. Every state change is audited (M1.6) and a user who
 * booked jobs last year must still be attributable — deleting the row would
 * orphan that history. "Suspended" is the destructive action, and it is
 * reversible.
 *
 * ── Two seats, one screen ─────────────────────────────────────────────────
 * The Administrator holds `users:manage` and sees all seven roles. Operations
 * holds `users:manage-customers` and sees the same screen narrowed to customer
 * users — because onboarding a customer includes getting their administrator
 * and supervisors into the portal, while staff accounts stay with W1/W16.
 *
 * The narrowing is applied to the QUERY, not to the rendered rows: filtering a
 * page of results after the fact leaves `meta.total` counting rows that are not
 * on screen, and the pager then offers pages that come back empty.
 */
const FILTER_KEYS = ['role', 'status', 'account'] as const;

/**
 * Staff and customers on separate tabs (Matt, 16 Nov: "Customer users and staff
 * users on separate tabs/pages"). Staff = office roles and drivers; customers =
 * the portal's two roles. The server applies the same split (`scope`).
 */
type UserTab = 'staff' | 'customers';

export function AdminUsersPage() {
  const toast = useToast();
  const { can } = useAuth();
  /** Full user administration, as opposed to the customer-only grant. */
  const canManageAll = can('users:manage');

  const controller = useListQuery({ filterKeys: FILTER_KEYS, defaultSort: 'name' });
  const [params, setParams] = useSearchParams();
  /*
   * A seat that manages customers only has no Staff tab: it sees the
   * customers' people and nothing else, as before.
   */
  const tab: UserTab = !canManageAll
    ? 'customers'
    : params.get('tab') === 'customers'
      ? 'customers'
      : 'staff';
  const setTab = (next: string) => {
    setParams((current) => {
      const target = new URLSearchParams(current);
      if (next === 'staff') target.delete('tab');
      else target.set('tab', next);
      // The other tab's roles and accounts mean nothing here, and page 3 of
      // one list is not page 3 of the other.
      target.delete('page');
      target.delete('role');
      target.delete('account');
      return target;
    });
  };
  const { data, error, isPending, isFetching, refetch } = useUserList({
    ...controller.query,
    filters: { ...controller.query.filters, scope: tab },
  });
  const accounts = useAccountOptions();

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [suspendTarget, setSuspendTarget] = useState<UserListItem | null>(null);

  const editing = useUser(editingId ?? undefined);
  const setStatus = useSetUserStatus();
  const resendInvite = useResendInvite();
  const sendPasswordLink = useSendPasswordLink();

  /*
   * Only the roles on this tab. Offering the other side's roles would be a
   * filter whose every result is "no users found".
   */
  const tabRoles = assignableRoles(canManageAll).filter(
    (role) => isCustomerRole(role) === (tab === 'customers'),
  );

  const filters: readonly FilterDefinition[] = [
    {
      key: 'role',
      label: 'Role',
      allLabel: tab === 'customers' ? 'All customer roles' : 'All staff roles',
      options: tabRoles.map((role) => ({
        value: role,
        label: ROLE_LABELS[role],
      })),
    },
    {
      key: 'status',
      label: 'Status',
      allLabel: 'All statuses',
      options: USER_STATUSES.map((status) => ({
        value: status,
        label: USER_STATUS_LABELS[status],
      })),
    },
    // A staff account has no customer account, so the filter is the customers' only.
    ...(tab === 'customers'
      ? [
          {
            key: 'account',
            label: 'Account',
            allLabel: 'All accounts',
            options: (accounts.data ?? []).map((option) => ({
              value: option.value,
              label: option.label,
            })),
          },
        ]
      : []),
  ];

  const changeStatus = async (user: UserListItem, status: UserListItem['status']) => {
    try {
      await setStatus.mutateAsync({ id: user.id, status });
      toast.success(
        status === 'suspended' ? `${user.name} suspended` : `${user.name} reactivated`,
        status === 'suspended' ? 'They can no longer sign in.' : 'They can sign in again.',
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    } finally {
      setSuspendTarget(null);
    }
  };

  const invite = async (user: UserListItem) => {
    try {
      const result = await resendInvite.mutateAsync(user.id);

      // Reports the send rather than the click: a failed provider used to look
      // exactly like a successful re-invitation from this screen.
      if (result.outcome === 'sent') {
        toast.success(
          'Invitation resent',
          `${result.channel === 'sms' ? 'Texted' : 'Emailed'} to ${result.toMasked ?? user.email ?? formatMobile(user.mobile)}.`,
        );
      } else {
        toast.warning(
          'Invitation not sent',
          result.detail ?? 'Nothing went out. Check their email and mobile, or tell them by phone.',
        );
      }
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  /*
   * Office staff create their OWN password (Matt, 2 Nov; the user's choice,
   * 3 Nov) — the office can only send them the link to do it, for a first
   * password or a forgotten one.
   */
  const sendLink = async (user: UserListItem) => {
    try {
      const { sentTo } = await sendPasswordLink.mutateAsync(user.id);
      toast.success(
        'Password link sent',
        `Emailed to ${sentTo}. It works once, for 72 hours — ${user.name} chooses the password.`,
      );
    } catch (caught) {
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  const allColumns: readonly DataTableColumn<UserListItem>[] = [
    {
      id: 'name',
      header: 'Name',
      sortKey: 'name',
      priority: 'primary',
      cell: (row) => (
        <span className="block">
          <span className="font-medium">{row.name}</span>
          <span className="block text-xs text-muted-foreground">
            {row.email ?? formatMobile(row.mobile)}
          </span>
        </span>
      ),
    },
    {
      id: 'role',
      header: 'Role',
      sortKey: 'role',
      priority: 'secondary',
      cell: (row) => <span className="text-sm">{ROLE_LABELS[row.role]}</span>,
    },
    {
      id: 'status',
      header: 'Status',
      sortKey: 'status',
      priority: 'secondary',
      cell: (row) => <UserStatusBadge status={row.status} />,
    },
    {
      id: 'account',
      header: 'Account',
      sortKey: 'account',
      priority: 'detail',
      /*
       * Never a bare dash. "—" reads as missing data whichever way it is taken,
       * and the two cases behind it are opposites: a staff account has no
       * account BY DESIGN, while a customer user without one is a broken record
       * whose portal would scope to nothing. Naming which is which turns the
       * column into something worth scanning.
       */
      cell: (row) => (
        <span className="text-muted-foreground">
          {row.accountName ?? (isCustomerRole(row.role) ? 'No account linked' : 'Not applicable')}
        </span>
      ),
    },
    {
      id: 'lastSignedInAt',
      header: 'Last sign-in',
      sortKey: 'lastSignedInAt',
      priority: 'detail',
      cell: (row) => (
        <span className="text-muted-foreground">
          {row.status === 'invited'
            ? 'Never — invitation pending'
            : formatDateTime(row.lastSignedInAt, 'Never signed in')}
        </span>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      className: 'w-14',
      cell: (row) => (
        <Menu
          align="end"
          triggerLabel={`Actions for ${row.name}`}
          triggerClassName="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          trigger={<MoreHorizontalIcon aria-hidden className="size-4" />}
        >
          <MenuItem
            onSelect={() => {
              setEditingId(row.id);
              setFormOpen(true);
            }}
          >
            Edit user
          </MenuItem>
          {row.status === 'invited' && (
            <MenuItem
              icon={SendIcon}
              onSelect={() => {
                void invite(row);
              }}
            >
              Resend invitation
            </MenuItem>
          )}
          {row.status !== 'suspended' && row.email && row.roles.some(isOfficeRole) && (
            <MenuItem
              icon={KeyRoundIcon}
              onSelect={() => {
                void sendLink(row);
              }}
            >
              Send password link
            </MenuItem>
          )}
          <MenuSeparator />
          {row.status === 'suspended' ? (
            <MenuItem
              icon={CheckIcon}
              onSelect={() => {
                void changeStatus(row, 'active');
              }}
            >
              Reactivate
            </MenuItem>
          ) : (
            <MenuItem
              icon={BanIcon}
              tone="destructive"
              onSelect={() => {
                setSuspendTarget(row);
              }}
            >
              Suspend access
            </MenuItem>
          )}
        </Menu>
      ),
    },
  ];

  // Every staff row would read "Not applicable" — the column is the customers' only.
  const columns =
    tab === 'customers' ? allColumns : allColumns.filter((column) => column.id !== 'account');

  return (
    <div className="space-y-6">
      <PageHeader
        title={canManageAll ? 'Users & access' : 'Customer users'}
        description={
          canManageAll
            ? 'The seven roles, who holds them, and the record of who signed in from where.'
            : 'Customer administrators and site supervisors, and the record of who signed in from where. Office and driver accounts are managed by the administrator.'
        }
        actions={
          <Button
            onClick={() => {
              setEditingId(null);
              setFormOpen(true);
            }}
          >
            <UserPlusIcon aria-hidden />
            {tab === 'customers' ? 'Invite customer user' : 'Invite staff member'}
          </Button>
        }
      />

      {canManageAll && (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList label="Which users">
            <TabsTrigger value="staff">Staff</TabsTrigger>
            <TabsTrigger value="customers">Customers</TabsTrigger>
          </TabsList>
        </Tabs>
      )}

      <Card className="overflow-hidden p-0">
        <DataTableToolbar
          controller={controller}
          searchPlaceholder="Search name, email or mobile…"
          filters={filters}
        />

        <DataTable
          caption={tab === 'customers' ? 'Customer users and roles' : 'Staff and roles'}
          columns={columns}
          rows={data?.data ?? []}
          getRowId={(row) => row.id}
          isPending={isPending}
          isFetching={isFetching && !isPending}
          error={error}
          onRetry={() => void refetch()}
          sort={controller.sort}
          onToggleSort={controller.toggleSort}
          isFiltered={controller.isFiltered}
          onClearFilters={controller.clearFilters}
          rowHref={(row) => `/admin/users/${row.id}`}
          empty={{
            icon: UsersIcon,
            title: tab === 'customers' ? 'No customer users yet' : 'No staff yet',
            description:
              tab === 'customers'
                ? 'Invite a customer administrator or a site supervisor to get started.'
                : 'Invite your first staff member to get started.',
          }}
        />

        {data && (
          <Pagination
            page={data.meta.page}
            pageSize={data.meta.pageSize}
            total={data.meta.total}
            onPageChange={controller.setPage}
            onPageSizeChange={controller.setPageSize}
            disabled={isFetching}
          />
        )}
      </Card>

      <UserFormDialog
        open={formOpen}
        onClose={() => {
          setFormOpen(false);
          setEditingId(null);
        }}
        user={editingId ? (editing.data ?? null) : null}
        // The Customers tab invites a customer; the Staff tab, office staff.
        defaultRole={tab === 'customers' ? CUSTOMER_ROLES[0] : 'office-staff'}
      />

      <ConfirmDialog
        open={suspendTarget !== null}
        onCancel={() => {
          setSuspendTarget(null);
        }}
        onConfirm={() => {
          if (suspendTarget) void changeStatus(suspendTarget, 'suspended');
        }}
        title={`Suspend ${suspendTarget?.name ?? 'this user'}?`}
        description="They will not be able to sign in. Their history stays intact and you can reactivate them at any time."
        confirmLabel="Suspend access"
        tone="destructive"
        pending={setStatus.isPending}
      />
    </div>
  );
}
