import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}

export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="flex min-h-40 flex-col items-center justify-center gap-2 text-center">
      <div className="rounded-full bg-blue-500/10 p-3 text-blue-400">
        <Icon aria-hidden="true" className="size-5" />
      </div>
      <div role="status">
        <p className="font-medium text-white">{title}</p>
        <p className="mt-1 max-w-xs text-sm text-gray-400">{description}</p>
      </div>
      {action}
    </div>
  );
}
