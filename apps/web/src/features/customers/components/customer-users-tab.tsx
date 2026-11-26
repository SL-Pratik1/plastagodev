import { ROLE_LABELS, type UserListItem } from '@plastago/shared';
import {
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Pagination,
} from '@plastago/ui';
import { UserPlusIcon, UsersIcon } from 'lucide-react';
import { useState } from 'react';
import { DataTable } from '@/components/data-table/data-table';
import type { DataTableColumn } from '@/components/data-table/types';
import { UserStatusBadge } from '@/components/domain-badges';
import { UserFormDialog } from '@/features/users/components/user-form-dialog';
import { useUserList } from '@/features/users/queries';
import { formatDateTime, formatMobile } from '@/lib/format';

const PAGE_SIZE = 20;

const COLUMNS: readonly DataTableColumn<UserListItem>[] = [
  {
    id: 'name',
    header: 'Name',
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
    priority: 'secondary',
    cell: (row) => <span className="text-sm">{ROLE_LABELS[row.role]}</span>,
  },
  {
    id: 'status',
    header: 'Status',
    priority: 'secondary',
    cell: (row) => <UserStatusBadge status={row.status} />,
  },
  {
    id: 'lastSignedInAt',
    header: 'Last sign-in',
    priority: 'detail',
    cell: (row) => (
      <span className="text-muted-foreground">
        {row.status === 'invited'
          ? 'Never — invitation pending'
          : formatDateTime(row.lastSignedInAt, 'Never signed in')}
      </span>
    ),
  },
];

/**
 * The customer's own people, on the customer's page (Matt, 16 Nov: "Customer
 * users should also be on a tab in the customers card file").
 *
 * The same list as Users → Customers, narrowed to this account, so the two can
 * never disagree. A row opens the user's own page, where everything about
 * their access is changed; "Invite user" starts on this customer.
 *
 * Shown only to a seat that may manage customer users — the page decides.
 */
export function CustomerUsersTab({ accountId }: { accountId: string }) {
  const [page, setPage] = useState(1);
  const [inviting, setInviting] = useState(false);

  const { data, error, isPending, isFetching, refetch } = useUserList({
    page,
    pageSize: PAGE_SIZE,
    sort: 'name',
    filters: { account: accountId, scope: 'customers' },
  });

  return (
    <Card className="overflow-hidden p-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <span>
          <CardTitle>Portal users</CardTitle>
          <CardDescription>
            Who from this customer can sign in to the portal — their administrators and site
            supervisors.
          </CardDescription>
        </span>
        <Button
          size="sm"
          onClick={() => {
            setInviting(true);
          }}
        >
          <UserPlusIcon aria-hidden />
          Invite user
        </Button>
      </CardHeader>

      <DataTable<UserListItem>
        caption="Portal users for this customer"
        columns={COLUMNS}
        rows={data?.data ?? []}
        getRowId={(row) => row.id}
        isPending={isPending}
        isFetching={isFetching && !isPending}
        error={error}
        onRetry={() => void refetch()}
        rowHref={(row) => `/admin/users/${row.id}`}
        empty={{
          icon: UsersIcon,
          title: 'No portal users yet',
          description: 'Invite a customer administrator or a site supervisor to get started.',
        }}
      />

      {data && data.meta.total > PAGE_SIZE && (
        <div className="border-t border-border px-4 py-3">
          <Pagination
            page={data.meta.page}
            pageSize={data.meta.pageSize}
            total={data.meta.total}
            onPageChange={setPage}
            disabled={isFetching}
          />
        </div>
      )}

      <UserFormDialog
        open={inviting}
        onClose={() => {
          setInviting(false);
        }}
        defaultRole="customer-administrator"
        defaultAccountId={accountId}
      />
    </Card>
  );
}
