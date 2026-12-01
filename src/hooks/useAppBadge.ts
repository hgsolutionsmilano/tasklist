import React from 'react';
import { Task } from '../types';
import {
  computeNextOverdueTickDelayMs,
  countOverdueTasks,
  getLocalTodayIso,
} from '../utils/overdueUtils';

export interface AppBadgeNavigator {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

export function isBadgingApiSupported(
  nav: AppBadgeNavigator | undefined = typeof navigator !== 'undefined'
    ? (navigator as AppBadgeNavigator)
    : undefined
): boolean {
  return (
    typeof nav?.setAppBadge === 'function' &&
    typeof nav?.clearAppBadge === 'function'
  );
}

export async function applyAppBadgeCount(
  count: number,
  nav: AppBadgeNavigator | undefined = typeof navigator !== 'undefined'
    ? (navigator as AppBadgeNavigator)
    : undefined
): Promise<boolean> {
  if (!isBadgingApiSupported(nav)) return false;
  try {
    if (count > 0) {
      await nav!.setAppBadge!(Math.min(999, Math.floor(count)));
    } else {
      await nav!.clearAppBadge!();
    }
    return true;
  } catch {
    return false;
  }
}

export function useAppBadge(
  tasks: Task[],
  enabled: boolean
): {
  overdueCount: number;
  todayIso: string;
  now: Date;
  badgingSupported: boolean;
} {
  const [now, setNow] = React.useState<Date>(() => new Date());
  const badgingSupported = React.useMemo(() => isBadgingApiSupported(), []);

  // Re-evaluate at minute/day boundaries, window focus, visibility change, and reconnect
  React.useEffect(() => {
    let timerId: number | undefined;

    const scheduleTick = () => {
      const current = new Date();
      setNow(current);
      const delay = computeNextOverdueTickDelayMs(current);
      timerId = window.setTimeout(scheduleTick, delay);
    };

    const delay = computeNextOverdueTickDelayMs(new Date());
    timerId = window.setTimeout(scheduleTick, delay);

    const refreshNow = () => setNow(new Date());
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshNow();
      }
    };

    window.addEventListener('focus', refreshNow);
    window.addEventListener('online', refreshNow);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
      window.removeEventListener('focus', refreshNow);
      window.removeEventListener('online', refreshNow);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const overdueCount = React.useMemo(
    () => (enabled ? countOverdueTasks(tasks, now) : 0),
    [tasks, now, enabled]
  );

  const todayIso = React.useMemo(() => getLocalTodayIso(now), [now]);

  React.useEffect(() => {
    const countToApply = enabled ? overdueCount : 0;
    void applyAppBadgeCount(countToApply);
    // Keep Service Worker aware when running in background/installed mode
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: 'SYNC_BADGE',
        count: countToApply,
      });
    }
  }, [overdueCount, enabled]);

  return {
    overdueCount,
    todayIso,
    now,
    badgingSupported,
  };
}
