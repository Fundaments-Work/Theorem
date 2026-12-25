
import { cn } from '../core/lib/utils';
import { ReactNode } from 'react';

export type PanelPosition = 'left' | 'right';

export interface PanelProps {
    visible: boolean;
    children: ReactNode;
    position?: PanelPosition;
    width?: string;
    className?: string;
    header?: ReactNode;
    label?: string;
}

export function Panel({
    visible,
    children,
    position = 'right',
    width = 'w-80',
    className,
    header,
    label = 'Panel',
}: PanelProps) {
    const isLeft = position === 'left';

    return (
        <div
            role="dialog"
            aria-modal={visible || undefined}
            aria-label={label}
            aria-hidden={!visible || undefined}
            inert={!visible}
            className={cn(
                'fixed top-0 h-[100dvh] max-w-[var(--layout-reader-panel-max-width-mobile)] z-[var(--z-reader-sheet)] flex flex-col',
                'pt-[var(--safe-area-top)] pb-[var(--safe-area-bottom)] pl-[var(--safe-area-left)] pr-[var(--safe-area-right)]',
                'transform transition-transform duration-[var(--duration-normal)] ease-[cubic-bezier(0.22,1,0.36,1)]',
                isLeft ? 'left-0 border-r' : 'right-0 border-l',
                visible
                    ? 'translate-x-0'
                    : isLeft ? '-translate-x-full' : 'translate-x-full',
                width,
                className
            )}
            style={{
                backgroundColor: 'var(--reader-bg, var(--color-surface))',
                borderColor: 'color-mix(in srgb, var(--reader-fg, var(--color-text-primary)) 15%, transparent)',
            }}
        >
            {header && (
                <div 
                    className="flex items-center justify-between p-5 border-b"
                    style={{ borderColor: 'color-mix(in srgb, var(--reader-fg, var(--color-text-primary)) 15%, transparent)' }}
                >
                    {header}
                </div>
            )}
            {children}
        </div>
    );
}

export interface FloatingPanelProps {
    visible: boolean;
    /** The dialog's accessible name ("Reading settings", "Search in book"...). */
    label: string;
    children: ReactNode;
    className?: string;
    anchor?: 'top-left' | 'top-right' | 'bottom';
}

export function FloatingPanel({
    visible,
    label,
    children,
    className,
    anchor = 'top-right',
}: FloatingPanelProps) {
    const isBottom = anchor === 'bottom';
    return (
        <div
            role="dialog"
            aria-modal={visible || undefined}
            aria-label={label}
            // A closed panel is only transparent; without this its controls stay in the tab order
            // and the accessibility tree as invisible, unnamed dialogs.
            aria-hidden={!visible || undefined}
            inert={!visible}
            className={cn(
                'fixed z-[var(--z-reader-sheet)] flex flex-col reader-sheet border-2',
                
                'left-0 right-0 bottom-0 pb-[var(--safe-area-bottom)] sm:pb-0 max-h-[var(--layout-floating-panel-max-height)]',
                
                isBottom
                    ? 'sm:top-auto sm:bottom-5 sm:left-auto sm:right-5 sm:max-h-[var(--layout-floating-panel-max-height-desktop)] sm:w-[var(--layout-floating-panel-width)]'
                    : 'sm:bottom-auto sm:top-[var(--layout-floating-panel-top-offset)] sm:max-h-[var(--layout-floating-panel-max-height-desktop)] sm:w-[var(--layout-floating-panel-width)]',
                !isBottom && anchor === 'top-right' && 'sm:left-auto sm:right-5',
                !isBottom && anchor === 'top-left' && 'sm:left-5 sm:right-auto',
                
                'transform transition-[transform,opacity] duration-[var(--duration-normal)] ease-[cubic-bezier(0.22,1,0.36,1)]',
                visible
                    ? 'translate-y-0 opacity-100'
                    : isBottom
                        ? 'translate-y-8 opacity-0 pointer-events-none'
                        : 'translate-y-8 opacity-0 pointer-events-none sm:-translate-y-2',
                className
            )}
        >
            {children}
        </div>
    );
}
