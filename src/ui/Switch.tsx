import { useId, type ComponentProps } from "react";
import { cn, resolveControlId } from "../core/lib/utils";

export interface SwitchProps extends Omit<ComponentProps<"button">, "onChange" | "type" | "role" | "aria-checked" | "aria-label"> {
    checked: boolean;
    onChange: (checked: boolean) => void;
    /** The setting's name. Required: the switch itself has no text unless `showLabel` is set. */
    label: string;
    showLabel?: boolean;
}

/**
 * An on/off setting. It is a button with `role="switch"`, so it keeps keyboard
 * behaviour and is announced as a switch. The track is square (radius 0) like everything else.
 */
export function Switch({ checked, onChange, label, showLabel = false, disabled, id, className, ...props }: SwitchProps) {
    const generatedId = useId();
    const switchId = resolveControlId("switch", label, generatedId, id);
    const button = (
        <button
            id={switchId}
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={disabled}
            onClick={() => onChange(!checked)}
            className={cn(
                "relative inline-flex h-6 w-11 shrink-0 items-center border transition-colors disabled:opacity-50",
                "before:content-[''] before:absolute before:-inset-y-2.5 before:-inset-x-1",
                checked
                    ? "border-[var(--color-accent)] bg-[var(--color-accent)]"
                    : "border-[var(--color-border-strong)] bg-[var(--color-surface-muted)]",
                className,
            )}
            {...props}
        >
            <span
                aria-hidden="true"
                className={cn(
                    "block h-4 w-4 transition-transform",
                    checked
                        ? "translate-x-6 bg-[var(--color-accent-contrast)]"
                        : "translate-x-1 bg-[var(--color-text-muted)]",
                )}
            />
        </button>
    );

    if (!showLabel) return button;

    return (
        <label htmlFor={switchId} className="inline-flex min-h-11 sm:min-h-8 cursor-pointer items-center gap-3 text-sm text-[color:var(--color-text-secondary)]">
            {button}
            <span>{label}</span>
        </label>
    );
}
