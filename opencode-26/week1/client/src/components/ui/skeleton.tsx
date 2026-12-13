'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

export type SkeletonProps = React.HTMLAttributes<HTMLDivElement>;

/**
 * Accessible placeholder block for loading states.
 * Respects `prefers-reduced-motion` via `motion-reduce:animate-none`.
 */
function Skeleton({ className, ...props }: SkeletonProps) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'animate-pulse motion-reduce:animate-none rounded-lg bg-[#1a1a1a]',
        className
      )}
      {...props}
    />
  );
}

export { Skeleton };
