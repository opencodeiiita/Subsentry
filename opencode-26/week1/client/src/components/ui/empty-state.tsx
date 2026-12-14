'use client';

import * as React from 'react';
import Link from 'next/link';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface EmptyStateAction {
  label: string;
  href?: string;
  onClick?: () => void;
  variant?: 'primary' | 'secondary';
}

export interface EmptyStateProps extends React.HTMLAttributes<HTMLDivElement> {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  compact?: boolean;
}

function ActionControl({ action }: { action: EmptyStateAction }) {
  const styles =
    action.variant === 'secondary'
      ? 'border border-[#2a2a2a] bg-[#141414] text-gray-200 hover:bg-[#1e1e1e] hover:border-[#3a3a3a]'
      : 'bg-blue-600 text-white hover:bg-blue-500';

  const baseClass = cn(
    'inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60',
    styles
  );

  if (action.href) {
    return (
      <Link href={action.href} className={baseClass}>
        {action.label}
      </Link>
    );
  }

  return (
    <button type="button" onClick={action.onClick} className={baseClass}>
      {action.label}
    </button>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  secondaryAction,
  compact = false,
  className,
  ...props
}: EmptyStateProps) {
  return (
    <div
      role="status"
      className={cn(
        'flex flex-col items-center justify-center text-center rounded-xl border border-dashed border-[#262626] bg-[#0b0b0b]/80',
        compact ? 'px-4 py-8' : 'px-6 py-12',
        className
      )}
      {...props}
    >
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[#242424] bg-[#141414] text-blue-400">
        <Icon className="h-5 w-5" aria-hidden="true" />
      </div>
      <h4 className="text-base font-medium text-white">{title}</h4>
      <p className="mt-1.5 max-w-sm text-sm text-gray-400">{description}</p>
      {(action || secondaryAction) && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          {action && <ActionControl action={action} />}
          {secondaryAction && (
            <ActionControl
              action={{ ...secondaryAction, variant: secondaryAction.variant ?? 'secondary' }}
            />
          )}
        </div>
      )}
    </div>
  );
}
