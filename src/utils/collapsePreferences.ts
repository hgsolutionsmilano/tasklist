export type CollapsedViewsMap = Record<string, boolean>;

const STORAGE_PREFIX = 'tempolist:collapsed-completed:v1:';
const MAX_STORED_VIEW_KEYS = 50;

export function getViewCollapseKey(
  platform: 'desktop' | 'mobile',
  view: string
): string {
  return `${platform}:${view}`.slice(0, 80);
}

export function sanitizeCollapsedViewsMap(raw: unknown): CollapsedViewsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(
      ([k, v]) =>
        typeof k === 'string' &&
        k.length >= 1 &&
        k.length <= 80 &&
        /^[a-zA-Z0-9_:\-]+$/.test(k) &&
        typeof v === 'boolean'
    )
    .slice(0, MAX_STORED_VIEW_KEYS);

  const out: CollapsedViewsMap = {};
  for (const [k, v] of entries) {
    out[k] = v as boolean;
  }
  return out;
}

export function readLocalCollapsedViews(uid: string): CollapsedViewsMap {
  if (typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${uid}`);
    if (!raw) return {};
    return sanitizeCollapsedViewsMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeLocalCollapsedViews(
  uid: string,
  map: CollapsedViewsMap
): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    const sanitized = sanitizeCollapsedViewsMap(map);
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${uid}`,
      JSON.stringify(sanitized)
    );
  } catch {
    // Storage quota or private mode failures should not break task views
  }
}

export function mergeCollapsedViews(
  localMap: CollapsedViewsMap,
  remoteMap?: CollapsedViewsMap
): CollapsedViewsMap {
  if (!remoteMap) return sanitizeCollapsedViewsMap(localMap);
  return sanitizeCollapsedViewsMap({
    ...localMap,
    ...remoteMap,
  });
}

export function setCollapsedStateForView(
  current: CollapsedViewsMap,
  viewKey: string,
  collapsed: boolean
): CollapsedViewsMap {
  const safeKey = viewKey.replace(/[^a-zA-Z0-9_:\-]/g, '-').slice(0, 80);
  const next: CollapsedViewsMap = {
    ...current,
    [safeKey]: collapsed,
  };
  const keys = Object.keys(next);
  if (keys.length > MAX_STORED_VIEW_KEYS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_STORED_VIEW_KEYS)) {
      if (oldKey !== safeKey) {
        delete next[oldKey];
      }
    }
  }
  return next;
}
