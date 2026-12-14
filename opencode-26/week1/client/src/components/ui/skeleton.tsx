import * as React from 'react';
import { cn } from '@/lib/utils';

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Optional accessible label when used as a standalone loading indicator */
  label?: string;
}

export function Skeleton({ className, label, ...props }: SkeletonProps) {
  return (
    <div
      aria-hidden={label ? undefined : 'true'}
      role={label ? 'status' : undefined}
      aria-label={label}
      className={cn(
        'animate-pulse motion-reduce:animate-none rounded-lg bg-[#1b1b1b]',
        className
      )}
      {...props}
    />
  );
}
