import * as React from 'react';
import { cn } from '@/lib/utils';

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Optional accessible label when used as a standalone loading region. */
  label?: string;
}

export function Skeleton({ className, label, ...props }: SkeletonProps) {
  return (
    <div
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn(
        'rounded-lg bg-[#1a1a1a] motion-safe:animate-pulse motion-reduce:animate-none',
        className
      )}
      {...props}
    />
  );
}
