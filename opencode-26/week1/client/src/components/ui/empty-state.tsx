'use client';

import * as React from 'react';
import Link from 'next/link';
import { Inbox } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface EmptyStateAction {
  label: string;
  href?: string;
  onClick?: () => void;
  icon?: React.ReactNode;
}

export interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: React.ReactNode;
  primaryAction?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  className?: string;
  children?: React.ReactNode;
}

function ActionControl({
  action,
  variant,
}: {
  action: EmptyStateAction;
  variant: 'primary' | 'secondary';
}) {
  const classes = cn(
    'inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f0f0f] w-full sm:w-auto',
    variant === 'primary'
      ? 'bg-gradient-to-r from-blue-500 to-purple-500 text-white hover:opacity-90 shadow-lg shadow-blue-500/20'
      : 'bg-[#1a1a1a] text-gray-200 border border-[#2a2a2a] hover:bg-[#242424] hover:text-white'
  );

  if (action.href) {
    return (
      <Link href={action.href} className={classes}>
        {action.icon}
        <span>{action.label}</span>
      </Link>
    );
  }

  return (
    <button type="button" onClick={action.onClick} className={classes}>
      {action.icon}
      <span>{action.label}</span>
    </button>
  );
}

/**
 * Reusable empty-state card with accessible structure and responsive CTAs.
 */
function EmptyState({
  title,
  description,
  icon,
  primaryAction,
  secondaryAction,
  className,
  children,
}: EmptyStateProps) {
  return (
    <div
      role="region"
      aria-label={title}
      className={cn(
        'flex flex-col items-center justify-center text-center rounded-2xl border border-[#1a1a1a] bg-[#0a0a0a]/60 px-5 py-8 sm:p-8',
        className
      )}
    >
      <div
        aria-hidden="true"
        className="w-12 h-12 rounded-xl bg-gradient-to-br from-blue-500/15 to-purple-500/15 border border-blue-500/20 flex items-center justify-center mb-4"
      >
        {icon ?? <Inbox className="w-6 h-6 text-blue-400" />}
      </div>

      <h4 className="text-base sm:text-lg font-semibold text-white mb-1.5">
        {title}
      </h4>

      {description && (
        <p className="text-sm text-gray-400 max-w-md mb-5 leading-relaxed">
          {description}
        </p>
      )}

      {(primaryAction || secondaryAction) && (
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-3 w-full sm:w-auto">
          {primaryAction && (
            <ActionControl action={primaryAction} variant="primary" />
          )}
          {secondaryAction && (
            <ActionControl action={secondaryAction} variant="secondary" />
          )}
        </div>
      )}

      {children}
    </div>
  );
}

export { EmptyState };
