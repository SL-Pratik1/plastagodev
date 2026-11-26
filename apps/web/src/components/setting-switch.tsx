import { Switch } from '@plastago/ui';

/**
 * One labelled switch that saves the moment it is flipped, with a line under
 * it saying what it does — or why it cannot be changed. Used for an email's
 * "Send this email" and "Keep a copy", and a text's "Send this text" (16 Nov).
 */
export function SettingSwitch({
  id,
  label,
  checked,
  disabled,
  hint,
  onCheckedChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  hint: string;
  onCheckedChange: (next: boolean) => void;
}) {
  const hintId = `${id}-hint`;
  return (
    <div className="flex max-w-xs flex-col items-end gap-1 text-right">
      <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
        {label}
        <Switch
          id={id}
          checked={checked}
          disabled={disabled}
          aria-describedby={hintId}
          onCheckedChange={onCheckedChange}
        />
      </label>
      <p id={hintId} className="text-xs text-muted-foreground">
        {hint}
      </p>
    </div>
  );
}
