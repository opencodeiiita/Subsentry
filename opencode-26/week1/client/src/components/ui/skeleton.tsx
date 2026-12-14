import { cn } from '@/lib/utils';

/**
 * Reusable loading placeholder.
 * Respects the user's reduced-motion preference and never announces itself to
 * screen readers, so assistive tech hears the surrounding status message only.
 */
export function Skeleton({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'relative overflow-hidden rounded-md bg-white/10',
        'before:absolute before:inset-0 before:-translate-x-full',
        'before:bg-gradient-to-r before:from-transparent before:via-white/10 before:to-transparent',
        'before:animate-[shimmer_1.6s_infinite]',
        'motion-reduce:before:animate-none',
        className
      )}
      {...props}
    />
  );
}

/** Announces a loading region to screen readers without visual noise. */
export function SkeletonStatus({ label }: { label: string }) {
  return (
    <span role="status" aria-live="polite" className="sr-only">
      {label}
    </span>
  );
}