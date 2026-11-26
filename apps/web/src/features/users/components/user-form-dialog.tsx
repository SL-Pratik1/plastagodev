import { zodResolver } from '@hookform/resolvers/zod';
import {
  isAustralianMobile,
  ROLE_LABELS,
  ROLE_PRIMARY_CHANNEL,
  ROLES,
  type Role,
  type User,
} from '@plastago/shared';
import {
  Alert,
  Button,
  Dialog,
  Field,
  Input,
  Select,
  Spinner,
  Textarea,
  useToast,
} from '@plastago/ui';
import { useEffect } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import * as z from 'zod';
import { useActiveBrands } from '@/features/brands/queries';
import { useAuth } from '@/features/auth/auth-context';
import {
  assignableRoles,
  audienceOf,
  isCustomerRole as isCustomerRoleName,
  type UserAudience,
} from '@/features/users/roles';
import { useAccountOptions } from '@/features/lookups/queries';
import { describeError } from '@/lib/error-message';
import { isServiceError } from '@/services/service-error';
import { useCreateUser, useUpdateUser } from '../queries';

/**
 * Create or edit a user (M1.5 · W2).
 *
 * ── The validation encodes real rules, not just "required" ─────────────────
 * Three of them come straight from the scope and would be invisible bugs if
 * left to the server alone:
 *
 *  1. **A customer role must have an account.** Without one the portal cannot
 *     scope what they see — they would get everything or nothing, and both are
 *     wrong (M1.5). Conversely a staff role must NOT have one.
 *  2. **Drivers and site supervisors need a mobile**, because §9 says they sign
 *     in by SMS. An email-only site supervisor is an account nobody can use.
 *  3. **Either an email or a mobile**, never neither — there has to be somewhere
 *     to send the one-time code, since there are no passwords.
 *
 * The form states each rule as a message about the person, not about the field.
 */
const FormSchema = z
  .object({
    name: z.string().trim().min(2, 'Enter their full name').max(80, 'Keep the name under 80 characters'),
    email: z.string().trim(),
    mobile: z.string().trim(),
    role: z.enum(ROLES),
    /**
     * The one dual-role case Matt confirmed: an allocator who also drives.
     *
     * 27:01: *"if we have a driver that calls in sick he'll take over for them
     * for the day."* A checkbox rather than a multi-select, because he was
     * equally clear that no other pairing is wanted (27:36) — a general role
     * matrix would invite combinations nobody has asked for and nobody tests.
     */
    alsoDrives: z.boolean(),
    jobTitle: z.string().trim().max(80, 'Keep the job title under 80 characters'),
    // Never shown: filled in on submit — see `onSubmit`.
    brandIds: z.array(z.string()),
    accountId: z.string(),
    notes: z.string().trim().max(500, 'Keep notes under 500 characters'),
  })
  .check((ctx) => {
    const { email, mobile, role, accountId } = ctx.value;

    if (!email && !mobile) {
      ctx.issues.push({
        code: 'custom',
        input: email,
        path: ['email'],
        message: 'Enter an email address or a mobile number — we need somewhere to send their code',
      });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      ctx.issues.push({
        code: 'custom',
        input: email,
        path: ['email'],
        message: 'Enter a valid email address',
      });
    }
    if (mobile && !isAustralianMobile(mobile)) {
      ctx.issues.push({
        code: 'custom',
        input: mobile,
        path: ['mobile'],
        message: 'Enter a valid Australian mobile number, e.g. 0412 345 678',
      });
    }
    if ((role === 'driver' || role === 'customer-site-supervisor') && !mobile) {
      ctx.issues.push({
        code: 'custom',
        input: mobile,
        path: ['mobile'],
        message: 'This role signs in by SMS, so a mobile number is required',
      });
    }

    const isCustomerRole = role.startsWith('customer-');
    if (isCustomerRole && !accountId) {
      ctx.issues.push({
        code: 'custom',
        input: accountId,
        path: ['accountId'],
        message: 'Customer users must belong to an account — it is what scopes what they can see',
      });
    }
    if (!isCustomerRole && accountId) {
      ctx.issues.push({
        code: 'custom',
        input: accountId,
        path: ['accountId'],
        message: 'Only customer roles belong to an account',
      });
    }
  });

type FormValues = z.infer<typeof FormSchema>;

const EMPTY: FormValues = {
  name: '',
  email: '',
  mobile: '',
  role: 'office-staff',
  alsoDrives: false,
  jobTitle: '',
  brandIds: [],
  accountId: '',
  notes: '',
};

export interface UserFormDialogProps {
  open: boolean;
  onClose: () => void;
  /** Omit to create. Supply to edit. */
  user?: User | null;
  /**
   * Where a NEW user starts (16 Nov): the Customers tab opens on a customer
   * role, and a customer's own page opens on that customer. Ignored when
   * editing, and a role this seat cannot give is ignored too.
   *
   * The starting role also decides which roles are offered (25 Nov): staff
   * roles from the Staff tab, the two customer roles from the Customers tab
   * and from a customer's page.
   */
  defaultRole?: Role;
  /** Set from a customer's own page: the account is filled in and cannot be changed. */
  defaultAccountId?: string;
}

export function UserFormDialog({
  open,
  onClose,
  user,
  defaultRole,
  defaultAccountId,
}: UserFormDialogProps) {
  const toast = useToast();
  const { can } = useAuth();
  const accounts = useAccountOptions();
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const editing = Boolean(user);

  /**
   * Which roles this seat may hand out.
   *
   * An operations seat holds `users:manage-customers`, so the dropdown offers
   * the Customer Administrator and the Site Supervisor and nothing else — the
   * restriction is visible in the control rather than discovered on submit.
   *
   * The edited user's own role is prepended when it is outside that set, which
   * only happens if a staff record is somehow opened from a narrowed seat. A
   * `<select>` whose value is not among its options silently reports the FIRST
   * option instead, so saving would quietly re-role an office worker — a much
   * worse outcome than showing a role that cannot be chosen fresh.
   */
  const canManageAll = can('users:manage');

  /*
   * Staff and customer users are kept apart (Matt, 16 Nov), so the dropdown
   * offers one side only: the person's own side when editing, else the side
   * the invite was opened from. Turning an office worker into a customer
   * login (or back) is not a role change anybody makes.
   */
  const audience: UserAudience = user
    ? audienceOf(user.role)
    : defaultRole
      ? audienceOf(defaultRole)
      : canManageAll
        ? 'staff'
        : 'customer';
  const roleOptions: readonly Role[] = (() => {
    const assignable = assignableRoles(canManageAll);
    const onThisSide = assignable.filter((option) => audienceOf(option) === audience);
    const allowed = onThisSide.length > 0 ? onThisSide : assignable;
    return user && !allowed.includes(user.role) ? [user.role, ...allowed] : allowed;
  })();

  /* Opened from a customer's own page: that customer, and no other. */
  const accountLocked = !editing && Boolean(defaultAccountId);
  const lockedAccountName =
    (accounts.data ?? []).find((option) => option.value === defaultAccountId)?.label ??
    'This customer';

  const {
    register,
    handleSubmit,
    control,
    reset,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(FormSchema),
    defaultValues: EMPTY,
    mode: 'onTouched',
  });

  // Reset when the dialog opens so a cancelled edit does not leak into the next.
  useEffect(() => {
    if (!open) return;
    reset(
      user
        ? {
            name: user.name,
            email: user.email ?? '',
            mobile: user.mobile ?? '',
            role: user.role,
            alsoDrives: user.roles.includes('driver') && user.role !== 'driver',
            jobTitle: user.jobTitle ?? '',
            brandIds: user.brandIds,
            accountId: user.accountId ?? '',
            notes: user.notes,
          }
        : // A seat that can only invite customers must not open on "Office
          // staff" — the first thing they would do is change it, every time.
          {
            ...EMPTY,
            role:
              defaultRole && assignableRoles(canManageAll).includes(defaultRole)
                ? defaultRole
                : canManageAll
                  ? EMPTY.role
                  : 'customer-administrator',
            accountId: defaultAccountId ?? EMPTY.accountId,
          },
    );
  }, [open, user, reset, canManageAll, defaultRole, defaultAccountId]);

  const role = useWatch({ control, name: 'role' });
  const isCustomerRole = role.startsWith('customer-');
  const channel = ROLE_PRIMARY_CHANNEL[role];

  /*
   * Nobody picks a person's brands any more (Matt, 6 Nov): the freight item
   * decides the brand on a job, its invoice and its certificate. A person's
   * brands are only a label, but the server still wants at least one brand
   * that is trading, so the form fills it in on submit.
   */
  const activeBrands = useActiveBrands();

  const onSubmit = async (values: FormValues) => {
    /*
     * Somebody being edited keeps the trading brands they already have. A new
     * person, or one left only on archived brands (the server refuses those),
     * is put on every trading brand.
     */
    const trading = activeBrands.map((brand) => brand.id);
    const kept = values.brandIds.filter((id) => trading.includes(id));
    const chosenBrands = kept.length > 0 ? kept : trading;
    if (chosenBrands.length === 0) {
      toast.error('Still loading', 'Give it a moment, then save again.');
      return;
    }

    // Belt and braces for the narrowed seat: the dropdown cannot offer a staff
    // role, but a stale form or a devtools edit should fail on the field rather
    // than reach the service.
    if (!canManageAll && !isCustomerRoleName(values.role)) {
      setError('role', {
        type: 'manual',
        message: 'You can invite customer administrators and site supervisors only',
      });
      return;
    }

    const { alsoDrives, ...rest } = values;
    const draft = {
      ...rest,
      accountId: values.accountId || null,
      brandIds: chosenBrands,
      // Only meaningful for an allocator — see `alsoDrives`.
      additionalRoles: alsoDrives && values.role === 'allocator' ? (['driver'] as const).slice() : [],
    };

    try {
      if (user) {
        await updateUser.mutateAsync({ id: user.id, draft });
        toast.success(`${values.name} updated`);
      } else {
        const { invitation } = await createUser.mutateAsync(draft);

        /*
         * The account is created either way, so the toast reports the SEND, not
         * the save. A cheerful "invitation sent" over a failed provider is how
         * somebody ends up waiting a week for an email that never left.
         */
        if (invitation.outcome === 'sent') {
          toast.success(
            `Invitation sent to ${values.name}`,
            invitation.channel === 'sms'
              ? `Texted to ${invitation.toMasked ?? 'their mobile'}. Nothing to install.`
              : `Emailed to ${invitation.toMasked ?? 'their address'}. Nothing to install.`,
          );
        } else if (invitation.outcome === 'skipped') {
          toast.warning(
            `${values.name} was added, but nobody has been told`,
            `${invitation.detail ?? 'No usable contact details'} — add an email or a mobile, then use Resend invitation.`,
          );
        } else {
          toast.warning(
            `${values.name} was added, but the invitation did not send`,
            'Use Resend invitation on their row, or tell them by phone — they can sign in as soon as they have their address.',
          );
        }
      }
      onClose();
    } catch (caught) {
      // Field errors from the service land on their fields; anything else is a
      // form-level message. Either way the dialog stays open with the data in it.
      if (isServiceError(caught) && Object.keys(caught.fieldErrors).length > 0) {
        for (const [field, message] of Object.entries(caught.fieldErrors)) {
          // Brands have no field on screen, so that one is said out loud instead.
          if (field === 'brandIds') {
            toast.error('A brand was archived while you were saving', 'Save again to use the trading brands.');
            continue;
          }
          setError(field as keyof FormValues, { type: 'server', message });
        }
        return;
      }
      const described = describeError(caught);
      toast.error(described.title, described.detail);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={isSubmitting ? () => undefined : onClose}
      title={
        editing
          ? `Edit ${user?.name ?? 'user'}`
          : audience === 'staff'
            ? 'Invite a staff member'
            : 'Invite a customer user'
      }
      description={
        editing
          ? 'Changes take effect the next time they sign in.'
          : audience === 'staff'
            ? 'They will receive a one-time code. There are no passwords in this product.'
            : 'A customer administrator or a site supervisor, attached to their account. They will receive a one-time code — there are no passwords in this product.'
      }
      size="lg"
      dismissible={!isSubmitting}
      footer={
        <>
          <Button
            variant="outline"
            onClick={onClose}
            disabled={isSubmitting}
            className="w-full sm:w-auto"
          >
            Cancel
          </Button>
          <Button
            form="user-form"
            type="submit"
            disabled={isSubmitting}
            className="w-full sm:w-auto"
          >
            {isSubmitting && <Spinner className="text-current" />}
            {editing ? 'Save changes' : 'Send invitation'}
          </Button>
        </>
      }
    >
      <form
        id="user-form"
        onSubmit={(event) => void handleSubmit(onSubmit)(event)}
        className="space-y-4 py-2"
        noValidate
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id="user-name" label="Full name" required error={errors.name?.message}>
            {(aria) => <Input {...aria} {...register('name')} autoComplete="off" />}
          </Field>

          <Field id="user-role" label="Role" required error={errors.role?.message}>
            {(aria) => (
              <Select {...aria} {...register('role')}>
                {roleOptions.map((option) => (
                  <option key={option} value={option}>
                    {ROLE_LABELS[option]}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          {/*
            Allocators only.
            Matt, 27:01, on his own driver manager: *"if we have a driver that
            calls in sick he'll take over for them for the day, so yes, he can be
            a driver and an allocator at the same time."* Nobody else needs a
            second role (27:36), so the option only appears where it applies
            rather than sitting on every user as a permanently-unticked box.
          */}
          {role === 'allocator' && (
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0" {...register('alsoDrives')} />
              <span>
                <span className="block text-sm font-medium">Also drives</span>
                <span className="block text-xs text-muted-foreground">
                  Gives them the driver app as well, so they can cover a shift. They switch between
                  the two from the account menu.
                </span>
              </span>
            </label>
          )}

          <Field
            id="user-email"
            label="Email address"
            error={errors.email?.message}
            hint={channel === 'email' ? 'This role signs in by email code.' : undefined}
          >
            {(aria) => (
              <Input
                {...aria}
                {...register('email')}
                type="email"
                autoComplete="off"
                placeholder="name@company.com.au"
              />
            )}
          </Field>

          <Field
            id="user-mobile"
            label="Mobile number"
            required={channel === 'sms'}
            error={errors.mobile?.message}
            hint={channel === 'sms' ? 'This role signs in by SMS code.' : undefined}
          >
            {(aria) => (
              <Input
                {...aria}
                {...register('mobile')}
                type="tel"
                inputMode="tel"
                autoComplete="off"
                placeholder="0412 345 678"
              />
            )}
          </Field>

          <Field id="user-job-title" label="Job title" error={errors.jobTitle?.message}>
            {(aria) => <Input {...aria} {...register('jobTitle')} autoComplete="off" />}
          </Field>

          {/*
            Customer users only: staff are not tied to an account, so for them the
            box is hidden. Hidden, not unmounted — the dropdown has to be there
            when the form is reset on open, or it comes up empty and the next
            save clears a customer user's account.
          */}
          <div className={isCustomerRole ? undefined : 'hidden'}>
            <Field
              id="user-account"
              label="Account"
              required={isCustomerRole}
              error={errors.accountId?.message}
              hint={
                accountLocked
                  ? 'Invited from this customer’s page, so it is set for you.'
                  : 'Scopes the portal to this account’s sites, jobs and invoices.'
              }
            >
              {(aria) =>
                accountLocked ? (
                  // Not registered: the id is already in the form (see the reset above).
                  <Input {...aria} value={lockedAccountName} readOnly className="bg-muted" />
                ) : (
                  <Select {...aria} {...register('accountId')} disabled={!isCustomerRole}>
                    <option value="">{isCustomerRole ? 'Choose an account…' : 'Not applicable'}</option>
                    {(accounts.data ?? []).map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                )
              }
            </Field>
          </div>
        </div>

        <Field id="user-notes" label="Notes" error={errors.notes?.message}>
          {(aria) => (
            <Textarea
              {...aria}
              {...register('notes')}
              rows={2}
              placeholder="Optional — internal only"
            />
          )}
        </Field>

        {role === 'driver' && (
          <Alert variant="info" title="Drivers use the separate driver app">
            This account signs in to the PlastaGo Driver app, not the console. Their run sheet,
            photos and status updates all live there.
          </Alert>
        )}
      </form>
    </Dialog>
  );
}
