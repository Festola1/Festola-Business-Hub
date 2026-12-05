import { CloudOff } from 'lucide-react';

export interface CloudOnlyNoticeProps {
  featureName: string;
  description?: string;
}

/**
 * Explicit, calm banner marking cloud-only services and live subscription verification
 * as requiring an active internet connection (never silently failing offline).
 */
export function CloudOnlyNotice({ featureName, description }: CloudOnlyNoticeProps) {
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-xl border border-[#F59E0B] bg-white p-4 text-sm shadow-2xs"
    >
      <CloudOff className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" aria-hidden="true" />
      <div className="min-w-0">
        <p className="font-semibold text-[#18181B]">
          {featureName} requires an internet connection
        </p>
        <p className="mt-0.5 text-xs text-[#6B7280]">
          {description ??
            'Cloud-only actions and live subscription verification are paused while offline. Reconnect to the internet to continue.'}
        </p>
      </div>
    </div>
  );
}
