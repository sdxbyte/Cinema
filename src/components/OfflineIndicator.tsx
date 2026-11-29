import React from 'react';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../lib/useOnlineStatus.ts';

export const OfflineIndicator: React.FC<{ onOpenDownloads?: () => void }> = ({ onOpenDownloads }) => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 left-4 md:bottom-6 md:left-6 z-40 flex items-center gap-3 rounded-lg border border-amber-500/30 bg-[#151310]/95 px-4 py-2.5 text-xs font-medium text-amber-200 shadow-xl backdrop-blur-md"
    >
      <WifiOff className="h-4 w-4 text-amber-400 shrink-0" aria-hidden="true" />
      <span>Offline Mode — Playing cached library and local downloads</span>
      {onOpenDownloads && (
        <button
          type="button"
          onClick={onOpenDownloads}
          className="ml-1 text-white underline underline-offset-4 hover:text-amber-300 whitespace-nowrap shrink-0"
        >
          Open Downloads
        </button>
      )}
    </div>
  );
};
