import { onAuthStateChanged, signInWithPopup, signOut, User } from 'firebase/auth';
import { collection, getDocs, query, where } from 'firebase/firestore';
import React from 'react';
import { AttachmentUploadStatusList } from './components/AttachmentUploadStatusList';
import { AuthGateScreen } from './components/AuthGateScreen';
import { CompletedTasksSection } from './components/CompletedTasksSection';
import { DesktopInspector } from './components/DesktopInspector';
import { DesktopTaskRow } from './components/DesktopTaskRow';
import { Icon } from './components/Icon';
import { MobileTaskDetail } from './components/MobileTaskDetail';
import { MobileTaskRow } from './components/MobileTaskRow';
import { NotificationSettingsModal } from './components/NotificationSettingsModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { QuickAddDesktopModal } from './components/QuickAddDesktopModal';
import { QuickAddMobileSheet } from './components/QuickAddMobileSheet';
import { RenameListModal } from './components/RenameListModal';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from './firebase';
import { applyAppBadgeCount, useAppBadge } from './hooks/useAppBadge';
import { usePWAInstall } from './hooks/usePWAInstall';
import {
  cloneAttachmentForDuplication,
  downloadAttachment,
  prepareAttachmentFile,
} from './services/attachmentService';
import {
  attachmentUploadManager,
  useUploadJobs,
} from './services/attachmentUploadManager';
import {
  addAttachmentToTaskInFirestore,
  AddAttachmentWorkflowOptions,
  createTaskListInFirestore,
  createTaskWithAttachments,
  CreateTaskUploadOptions,
  deleteRecurringSeriesInFirestore,
  deleteTaskWithAttachmentsInFirestore,
  ensureUserProvisioned,
  getDefaultNotificationSettings,
  mapAttachmentSnapshot,
  reconcilePendingRecurringTaskInFirestore,
  removeAttachmentFromTaskInFirestore,
  renameTaskListInFirestore,
  rescheduleOverdueTasksInFirestore,
  resetDemoDataInFirestore,
  subscribeLists,
  subscribePreferences,
  subscribeTaskAttachments,
  subscribeTasks,
  toggleTaskCompletedInFirestore,
  updatePreferencesInFirestore,
  updateTaskDetailsInFirestore,
} from './services/firestoreService';
import {
  checkMessagingEnvironmentSupport,
  cleanupDeviceRegistrationOnSignOut,
  getBrowserNotificationPermission,
  getOrCreateStableDeviceId,
  removeRegisteredDevice,
  subscribeForegroundPushMessages,
  subscribeRegisteredDevices,
  syncDevicePushRegistration,
} from './services/messagingService';
import { subscribeServiceWorkerRegistration } from './services/pwaService';
import {
  Attachment,
  FilterMode,
  ListColorToken,
  MobileTab,
  NavDestination,
  NotificationSettings,
  RecurrenceRule,
  RegisteredDevice,
  SortMode,
  Task,
  TaskList,
} from './types';
import { AttachmentError } from './utils/attachmentUtils';
import {
  CollapsedViewsMap,
  getViewCollapseKey,
  mergeCollapsedViews,
  readLocalCollapsedViews,
  setCollapsedStateForView,
  writeLocalCollapsedViews,
} from './utils/collapsePreferences';
import {
  LIST_NAME_MAX_LENGTH,
  validateListName,
} from './utils/listValidation';
import {
  getLocalTodayIso,
  leadTimeToTaskReminderLabel,
} from './utils/overdueUtils';
import { buildRecurrenceRule } from './utils/recurrenceEngine';
import {
  addDaysIso,
  buildRecurrenceLabel,
  detectNaturalRecurrence,
  formatDayHeader,
  formatLocalHeaderDate,
  formatTaskDueDateTime,
  getListColorClasses,
  isOverdue,
  isWithinNext7Days,
} from './utils/taskHelpers';

const PRIORITY_RANK: Record<Task['priority'], number> = {
  high: 0,
  medium: 1,
  low: 2,
  none: 3,
};

export default function App() {
  const [authReady, setAuthReady] = React.useState(false);
  const [user, setUser] = React.useState<User | null>(null);
  const [authLoading, setAuthLoading] = React.useState(false);
  const [authError, setAuthError] = React.useState<string | null>(null);
  const [syncReady, setSyncReady] = React.useState(false);
  const [asyncError, setAsyncError] = React.useState<Error | null>(null);

  if (asyncError) {
    throw asyncError;
  }

  const [rawTasks, setRawTasks] = React.useState<Omit<Task, 'attachments'>[]>([]);
  const [attachmentsByTaskId, setAttachmentsByTaskId] = React.useState<
    Record<string, Attachment[]>
  >({});
  const [lists, setLists] = React.useState<TaskList[]>([]);
  const [darkMode, setDarkMode] = React.useState<boolean>(false);

  const [destination, setDestination] = React.useState<NavDestination>({
    kind: 'smart',
    id: 'oggi',
  });
  const [mobileTab, setMobileTab] = React.useState<MobileTab>('oggi');
  const [mobileSelectedListId, setMobileSelectedListId] = React.useState<string | null>(
    null
  );
  const [mobileCalendarDay, setMobileCalendarDay] = React.useState<string>(() =>
    getLocalTodayIso()
  );

  const [selectedTaskId, setSelectedTaskId] = React.useState<string | null>(
    'task-today-1'
  );
  const [mobileDetailTaskId, setMobileDetailTaskId] = React.useState<string | null>(
    null
  );

  const pwa = usePWAInstall();
  const [showNotificationSettings, setShowNotificationSettings] =
    React.useState(false);
  const [notificationSettings, setNotificationSettings] =
    React.useState<NotificationSettings>(() => getDefaultNotificationSettings());
  const [notificationPermission, setNotificationPermission] = React.useState<
    NotificationPermission | 'unsupported'
  >(() => getBrowserNotificationPermission());
  const [messagingSupport, setMessagingSupport] = React.useState<{
    supported: boolean;
    reason?: string;
  }>({ supported: true });
  const [requestingNotificationPerm, setRequestingNotificationPerm] =
    React.useState(false);
  const [registeredDevices, setRegisteredDevices] = React.useState<
    RegisteredDevice[]
  >([]);
  const [lastPushSyncMessage, setLastPushSyncMessage] = React.useState<
    string | null
  >(null);
  const [swReadyTick, setSwReadyTick] = React.useState(0);
  const [pendingDeepLinkTaskId, setPendingDeepLinkTaskId] = React.useState<
    string | null
  >(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const qTask = params.get('taskId');
    if (qTask) return qTask;
    if (window.location.hash.startsWith('#task=')) {
      return decodeURIComponent(window.location.hash.slice(6));
    }
    return null;
  });
  const [foregroundPushNotice, setForegroundPushNotice] = React.useState<{
    title: string;
    body: string;
    taskId?: string;
  } | null>(null);
  const currentDeviceId = React.useMemo(() => getOrCreateStableDeviceId(), []);

  const [searchQuery, setSearchQuery] = React.useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = React.useState(false);

  const [sortMode, setSortMode] = React.useState<SortMode>('manual');
  const [filterMode, setFilterMode] = React.useState<FilterMode>('all');
  const [showSortPopover, setShowSortPopover] = React.useState(false);

  const [showNotifications, setShowNotifications] = React.useState(false);
  const [showProfileMenu, setShowProfileMenu] = React.useState(false);
  const [showMobileMoreMenu, setShowMobileMoreMenu] = React.useState(false);

  const [addingList, setAddingList] = React.useState(false);
  const [newListName, setNewListName] = React.useState('');
  const [newListColor, setNewListColor] = React.useState<ListColorToken>('primary');
  const [openListMenuKey, setOpenListMenuKey] = React.useState<string | null>(
    null
  );
  const [renamingListId, setRenamingListId] = React.useState<string | null>(
    null
  );

  // Inline quick add bar state
  const [inlineTitle, setInlineTitle] = React.useState('');
  const [inlineRecurrence, setInlineRecurrence] = React.useState<RecurrenceRule>(
    buildRecurrenceLabel('none')
  );
  const [inlineAttachments, setInlineAttachments] = React.useState<Attachment[]>([]);
  const [showInlineRecurrenceMenu, setShowInlineRecurrenceMenu] = React.useState(false);
  const [inlineSubmitting, setInlineSubmitting] = React.useState(false);
  const inlineFileInputRef = React.useRef<HTMLInputElement>(null);
  const inlineAbortRef = React.useRef<AbortController | null>(null);
  const inlineUploadJobs = useUploadJobs('inline-add');

  // Modals & per-attachment activity state
  const [desktopModalOpen, setDesktopModalOpen] = React.useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = React.useState(false);
  const [downloadingAttachmentIds, setDownloadingAttachmentIds] = React.useState<
    Record<string, boolean>
  >({});
  const [removingAttachmentIds, setRemovingAttachmentIds] = React.useState<
    Record<string, boolean>
  >({});
  const [attachmentDownloadErrors, setAttachmentDownloadErrors] = React.useState<
    Record<string, string>
  >({});

  // Completed section collapse preferences (per user, per view)
  const [collapsedViews, setCollapsedViews] = React.useState<CollapsedViewsMap>({});
  const [pendingWriteTaskIds, setPendingWriteTaskIds] = React.useState<Set<string>>(
    () => new Set()
  );
  const [offlinePendingTaskIds, setOfflinePendingTaskIds] = React.useState<string[]>([]);
  const [isOnline, setIsOnline] = React.useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const togglingTaskIdsRef = React.useRef<Set<string>>(new Set());
  const reconcilingTaskIdsRef = React.useRef<Set<string>>(new Set());

  // Toast feedback
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);
  const toastTimerRef = React.useRef<number | null>(null);

  const showToast = React.useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMessage(null), 3000);
  }, []);

  // Sync dark class & PWA theme-color meta
  React.useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', darkMode ? '#0D0E12' : '#4F5D8C');
    }
  }, [darkMode]);

  // Check Web Push / Messaging capability & refresh notification permission on focus
  React.useEffect(() => {
    let mounted = true;
    void checkMessagingEnvironmentSupport().then((res) => {
      if (mounted) setMessagingSupport(res);
    });
    const refreshPerm = () => setNotificationPermission(getBrowserNotificationPermission());
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') refreshPerm();
    };
    window.addEventListener('focus', refreshPerm);
    document.addEventListener('visibilitychange', handleVisibility);
    const unsubSw = subscribeServiceWorkerRegistration((reg) => {
      if (reg && mounted) setSwReadyTick((t) => t + 1);
    });
    return () => {
      mounted = false;
      window.removeEventListener('focus', refreshPerm);
      document.removeEventListener('visibilitychange', handleVisibility);
      unsubSw();
    };
  }, []);

  // Listen to Service Worker notification-click deep links
  React.useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    const handleSwMessage = (event: MessageEvent) => {
      const payload = event.data as { type?: string; taskId?: string } | undefined;
      if (payload?.type === 'OPEN_TASK_NOTIFICATION') {
        setPendingDeepLinkTaskId(payload.taskId || '__dashboard__');
      }
    };
    navigator.serviceWorker.addEventListener('message', handleSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
    };
  }, []);

  // Track browser online/offline transitions
  React.useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Listen to Firebase Auth state
  React.useEffect(() => {
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
      if (!firebaseUser) {
        setRawTasks([]);
        setLists([]);
        setAttachmentsByTaskId({});
        setCollapsedViews({});
        setRegisteredDevices([]);
        setNotificationSettings(getDefaultNotificationSettings());
        setPendingWriteTaskIds(new Set());
        setOfflinePendingTaskIds([]);
        setDownloadingAttachmentIds({});
        setRemovingAttachmentIds({});
        setAttachmentDownloadErrors({});
        setSyncReady(false);
        void applyAppBadgeCount(0);
        for (const job of attachmentUploadManager.getJobs()) {
          attachmentUploadManager.clearScope(job.scopeKey, true);
        }
      } else {
        setCollapsedViews(readLocalCollapsedViews(firebaseUser.uid));
        try {
          const rawPending = window.localStorage.getItem(
            `tempolist:pending-recurrence:v1:${firebaseUser.uid}`
          );
          if (rawPending) {
            const parsed = JSON.parse(rawPending);
            if (Array.isArray(parsed)) {
              setOfflinePendingTaskIds(
                parsed.filter((id): id is string => typeof id === 'string')
              );
            }
          }
        } catch {
          setOfflinePendingTaskIds([]);
        }
      }
    });
    return () => unsub();
  }, []);

  // Provision user and subscribe to Firestore collections once signed in
  React.useEffect(() => {
    if (!authReady || !user) return;
    let active = true;
    let unsubPrefs: (() => void) | undefined;
    let unsubLists: (() => void) | undefined;
    let unsubTasks: (() => void) | undefined;
    let unsubDevices: (() => void) | undefined;

    (async () => {
      try {
        await ensureUserProvisioned(user);
        if (!active) return;

        unsubPrefs = subscribePreferences(user.uid, (prefs) => {
          setDarkMode(prefs.theme === 'dark');
          setSortMode(prefs.defaultSort);
          if (prefs.notificationSettings) {
            setNotificationSettings(prefs.notificationSettings);
          }
          setCollapsedViews((prev) => {
            const merged = mergeCollapsedViews(prev, prefs.collapsedCompletedViews);
            writeLocalCollapsedViews(user.uid, merged);
            return merged;
          });
        });
        unsubLists = subscribeLists(user.uid, (items) => {
          setLists(items);
        });
        unsubTasks = subscribeTasks(user.uid, (items, pendingIds) => {
          setRawTasks(items);
          setPendingWriteTaskIds(pendingIds);
          setSyncReady(true);
          setSelectedTaskId((prev) => {
            if (prev && items.some((t) => t.id === prev)) return prev;
            return items.find((t) => !t.completed)?.id ?? items[0]?.id ?? null;
          });
        });
        unsubDevices = subscribeRegisteredDevices(user.uid, (devs) => {
          setRegisteredDevices(devs);
        });
      } catch (err) {
        if (active) {
          setAsyncError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();

    return () => {
      active = false;
      unsubPrefs?.();
      unsubLists?.();
      unsubTasks?.();
      unsubDevices?.();
    };
  }, [authReady, user]);

  // Real-time subscription for currently inspected task attachments
  const activeDetailTaskId = mobileDetailTaskId ?? selectedTaskId;
  React.useEffect(() => {
    if (!user || !activeDetailTaskId) return;
    const unsub = subscribeTaskAttachments(user.uid, activeDetailTaskId, (atts) => {
      setAttachmentsByTaskId((prev) => ({
        ...prev,
        [activeDetailTaskId]: atts,
      }));
    });
    return () => unsub();
  }, [user, activeDetailTaskId]);

  // Hydrate attachment metadata for tasks with attachmentCount > 0 (for search)
  React.useEffect(() => {
    if (!user || rawTasks.length === 0) return;
    const missing = rawTasks.filter(
      (t) => (t.attachmentCount ?? 0) > 0 && attachmentsByTaskId[t.id] === undefined
    );
    if (missing.length === 0) return;

    let cancelled = false;
    (async () => {
      for (const t of missing) {
        const path = `users/${user.uid}/tasks/${t.id}/attachments`;
        try {
          const snap = await getDocs(
            query(
              collection(db, 'users', user.uid, 'tasks', t.id, 'attachments'),
              where('uid', '==', user.uid)
            )
          );
          if (cancelled) return;
          const items: Attachment[] = snap.docs.map((d) => mapAttachmentSnapshot(d));
          setAttachmentsByTaskId((prev) => ({ ...prev, [t.id]: items }));
        } catch (err) {
          handleFirestoreError(err, OperationType.LIST, path);
        }
      }
    })().catch((err) => {
      if (!cancelled) {
        setAsyncError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [user, rawTasks, attachmentsByTaskId]);

  // Combine tasks with loaded attachments
  const tasks: Task[] = React.useMemo(
    () =>
      rawTasks.map((t) => ({
        ...t,
        attachments: attachmentsByTaskId[t.id] ?? [],
      })),
    [rawTasks, attachmentsByTaskId]
  );

  // Persist offline pending recurrence IDs locally per user
  const persistOfflinePendingIds = React.useCallback(
    (uid: string, ids: string[]) => {
      try {
        window.localStorage.setItem(
          `tempolist:pending-recurrence:v1:${uid}`,
          JSON.stringify(ids)
        );
      } catch {
        // Ignore storage errors in restricted environments
      }
    },
    []
  );

  // Reconcile offline recurring task completions once connectivity returns and pending writes flush
  React.useEffect(() => {
    if (!user || !isOnline || offlinePendingTaskIds.length === 0) return;
    const candidates = offlinePendingTaskIds.filter((id) => {
      if (pendingWriteTaskIds.has(id)) return false;
      if (reconcilingTaskIdsRef.current.has(id)) return false;
      if (togglingTaskIdsRef.current.has(id)) return false;
      return true;
    });
    if (candidates.length === 0) return;

    let cancelled = false;
    (async () => {
      const processedIds: string[] = [];
      for (const taskId of candidates) {
        if (cancelled) break;
        const target = tasks.find((t) => t.id === taskId);
        if (!target) {
          processedIds.push(taskId);
          continue;
        }
        reconcilingTaskIdsRef.current.add(taskId);
        try {
          const res = await reconcilePendingRecurringTaskInFirestore(user.uid, target);
          if (!res.offlinePending) {
            processedIds.push(taskId);
            if (res.outcome === 'completed-generated' && res.nextDueDate) {
              showToast(
                `Sincronizzato: creata occorrenza per ${formatDayHeader(res.nextDueDate)}`
              );
            }
          }
        } catch {
          // Leave in queue to retry on next snapshot/online transition
        } finally {
          reconcilingTaskIdsRef.current.delete(taskId);
        }
      }
      if (!cancelled && processedIds.length > 0) {
        setOfflinePendingTaskIds((prev) => {
          const next = prev.filter((id) => !processedIds.includes(id));
          persistOfflinePendingIds(user.uid, next);
          return next;
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    user,
    isOnline,
    offlinePendingTaskIds,
    pendingWriteTaskIds,
    tasks,
    persistOfflinePendingIds,
    showToast,
  ]);

  // Real-time overdue badge sync across clock ticks, visibility & Firestore snapshots
  const { overdueCount, todayIso, now, badgingSupported } = useAppBadge(
    tasks,
    Boolean(user && syncReady)
  );
  const headerDateLabel = React.useMemo(() => formatLocalHeaderDate(now), [now]);
  const defaultTaskReminderLabel = React.useMemo(
    () => leadTimeToTaskReminderLabel(notificationSettings.defaultLeadTime),
    [notificationSettings.defaultLeadTime]
  );

  // Sync FCM device token when user is signed in and notifications are granted + enabled
  React.useEffect(() => {
    if (!user || !syncReady) return;
    const shouldRegister =
      notificationSettings.enabled && notificationPermission === 'granted';
    let cancelled = false;
    void syncDevicePushRegistration(user.uid, shouldRegister).then((res) => {
      if (cancelled) return;
      if (res.message) {
        setLastPushSyncMessage(res.message);
      } else if (res.status === 'registered') {
        setLastPushSyncMessage(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    user,
    syncReady,
    notificationSettings.enabled,
    notificationPermission,
    swReadyTick,
  ]);

  // Foreground FCM message listener (shows clean in-app notice without OS duplicate)
  React.useEffect(() => {
    if (!user || !notificationSettings.enabled || notificationPermission !== 'granted') {
      return;
    }
    let unsub: (() => void) | undefined;
    let active = true;
    void subscribeForegroundPushMessages((msg) => {
      if (!active) return;
      setForegroundPushNotice(msg);
    }).then((fn) => {
      if (active) unsub = fn;
      else fn();
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [user, notificationSettings.enabled, notificationPermission]);

  const openTaskFromDeepLink = React.useCallback(
    (taskId: string) => {
      if (!taskId || taskId === '__dashboard__') {
        setDestination({ kind: 'smart', id: 'oggi' });
        setMobileTab('oggi');
        setMobileDetailTaskId(null);
        return;
      }
      const target = tasks.find((t) => t.id === taskId);
      if (!target) {
        setDestination({ kind: 'smart', id: 'oggi' });
        setMobileTab('oggi');
        setMobileDetailTaskId(null);
        showToast('L’attività collegata alla notifica non è più disponibile.');
        return;
      }
      setSearchQuery('');
      setSelectedTaskId(target.id);
      if (target.listId) {
        setDestination({ kind: 'list', id: target.listId });
      } else {
        setDestination({ kind: 'smart', id: 'oggi' });
      }
      if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        setMobileDetailTaskId(target.id);
      }
    },
    [tasks, showToast]
  );

  // Resolve pending notification deep links once tasks are synced
  React.useEffect(() => {
    if (!authReady || !user || !syncReady || !pendingDeepLinkTaskId) return;
    const targetId = pendingDeepLinkTaskId;
    setPendingDeepLinkTaskId(null);
    openTaskFromDeepLink(targetId);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('taskId') || url.hash.startsWith('#task=')) {
        url.searchParams.delete('taskId');
        if (url.hash.startsWith('#task=')) url.hash = '';
        window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      }
    }
  }, [authReady, user, syncReady, pendingDeepLinkTaskId, openTaskFromDeepLink]);

  // Derived counts for sidebar
  const counts = React.useMemo(() => {
    const oggi = tasks.filter(
      (t) => !t.completed && t.dueDate !== null && t.dueDate <= todayIso
    ).length;
    const prossimi7 = tasks.filter(
      (t) => !t.completed && (isOverdue(t, now) || isWithinNext7Days(t.dueDate, todayIso))
    ).length;
    const inbox = tasks.filter((t) => !t.completed && t.listId === null).length;
    const ricorrenti = tasks.filter(
      (t) => !t.completed && t.recurrence.type !== 'none'
    ).length;
    const byList: Record<string, number> = {};
    for (const l of lists) {
      byList[l.id] = tasks.filter((t) => !t.completed && t.listId === l.id).length;
    }
    return { oggi, prossimi7, inbox, ricorrenti, byList };
  }, [tasks, lists, todayIso, now]);

  // Auth handlers
  const handleSignIn = async () => {
    setAuthLoading(true);
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(
        err instanceof Error
          ? err.message
          : 'Impossibile completare l’accesso con Google.'
      );
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    setShowProfileMenu(false);
    setShowMobileMoreMenu(false);
    setShowNotificationSettings(false);
    if (user) {
      await cleanupDeviceRegistrationOnSignOut(user.uid);
    }
    await applyAppBadgeCount(0);
    await signOut(auth);
  };

  const handleUpdateNotificationSettings = async (
    next: NotificationSettings
  ) => {
    setNotificationSettings(next);
    if (!user) return;
    try {
      await updatePreferencesInFirestore(user.uid, {
        notificationSettings: next,
        defaultReminder: leadTimeToTaskReminderLabel(next.defaultLeadTime),
      });
    } catch (err) {
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleRequestEnableNotifications = async () => {
    if (!('Notification' in window)) {
      setNotificationPermission('unsupported');
      return;
    }
    setRequestingNotificationPerm(true);
    try {
      const result = await Notification.requestPermission();
      setNotificationPermission(result);
      if (result === 'granted') {
        const next: NotificationSettings = {
          ...notificationSettings,
          enabled: true,
        };
        await handleUpdateNotificationSettings(next);
        if (user) {
          const regResult = await syncDevicePushRegistration(user.uid, true);
          if (regResult.status === 'registered') {
            showToast('Notifiche push attivate su questo dispositivo');
          } else if (regResult.message) {
            setLastPushSyncMessage(regResult.message);
            showToast('Permesso notifiche concesso');
          }
        }
      } else if (result === 'denied') {
        showToast('Permesso notifiche negato dal browser');
      }
    } finally {
      setRequestingNotificationPerm(false);
    }
  };

  const handleRemoveRegisteredDevice = async (deviceId: string) => {
    if (!user) return;
    await removeRegisteredDevice(user.uid, deviceId);
    showToast('Dispositivo rimosso dalle notifiche');
  };

  // CRUD handlers backed by Firestore & Firebase Storage
  const handleCreateTask = async (
    input: Omit<Task, 'id' | 'createdAtLabel'>,
    options?: CreateTaskUploadOptions
  ) => {
    if (!user) {
      const sessionErr = new AttachmentError(
        'SESSION_EXPIRED',
        'Sessione scaduta. Effettua nuovamente il login con Google.'
      );
      showToast(sessionErr.message);
      throw sessionErr;
    }
    try {
      const id = await createTaskWithAttachments(user.uid, input, options);
      setSelectedTaskId(id);
      showToast(`Attività "${input.title}" aggiunta`);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Impossibile creare l’attività o caricare gli allegati.';
      showToast(message);
      throw err;
    }
  };

  const handleUpdateTask = async (taskId: string, patch: Partial<Task>) => {
    if (!user) return;
    try {
      await updateTaskDetailsInFirestore(user.uid, taskId, patch);
    } catch (err) {
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleToggleComplete = async (taskId: string) => {
    if (!user) return;
    if (togglingTaskIdsRef.current.has(taskId)) return;
    const target = tasks.find((t) => t.id === taskId);
    if (!target) return;

    togglingTaskIdsRef.current.add(taskId);
    try {
      const result = await toggleTaskCompletedInFirestore(user.uid, target);
      if (result.outcome === 'reopened') {
        setOfflinePendingTaskIds((prev) => {
          if (!prev.includes(taskId)) return prev;
          const next = prev.filter((id) => id !== taskId);
          persistOfflinePendingIds(user.uid, next);
          return next;
        });
      } else if (result.outcome === 'offline-queued' && result.offlinePending) {
        setOfflinePendingTaskIds((prev) => {
          if (prev.includes(taskId)) return prev;
          const next = [...prev, taskId];
          persistOfflinePendingIds(user.uid, next);
          return next;
        });
        showToast(
          'Completata offline: la prossima occorrenza verrà creata al ripristino della rete'
        );
      } else if (result.outcome === 'completed-generated' && result.nextDueDate) {
        showToast(
          `Completata! Nuova occorrenza per ${formatDayHeader(result.nextDueDate)}`
        );
      } else if (result.outcome === 'completed-series-ended') {
        showToast('Attività completata: serie ricorrente terminata');
      } else if (result.outcome === 'completed-series-cancelled') {
        showToast('Attività completata: serie ricorrente disattivata');
      }
    } catch (err) {
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      togglingTaskIdsRef.current.delete(taskId);
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!user) return;
    try {
      await deleteTaskWithAttachmentsInFirestore(user.uid, taskId);
      if (selectedTaskId === taskId) {
        const remaining = tasks.filter((t) => t.id !== taskId);
        setSelectedTaskId(remaining[0]?.id ?? null);
      }
      showToast('Attività eliminata');
    } catch (err) {
      if (err instanceof AttachmentError) {
        showToast(err.message);
        return;
      }
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleDeleteSeries = async (task: Task) => {
    if (!user) return;
    const seriesId = task.recurrenceSeriesId || task.id;
    try {
      const removed = await deleteRecurringSeriesInFirestore(user.uid, seriesId);
      if (
        selectedTaskId &&
        (selectedTaskId === task.id ||
          tasks.find((t) => t.id === selectedTaskId)?.recurrenceSeriesId === seriesId)
      ) {
        const remaining = tasks.filter(
          (t) => t.id !== seriesId && t.recurrenceSeriesId !== seriesId
        );
        setSelectedTaskId(remaining[0]?.id ?? null);
      }
      showToast(
        removed === 1
          ? 'Serie ricorrente eliminata'
          : `Serie ricorrente eliminata (${removed} attività)`
      );
    } catch (err) {
      if (err instanceof AttachmentError) {
        showToast(err.message);
        return;
      }
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleDuplicateTask = async (task: Task) => {
    if (!user) return;
    try {
      const clonedAttachments: Attachment[] = [];
      for (const att of task.attachments) {
        const cloned = await cloneAttachmentForDuplication(att, user.uid);
        if (cloned.prepared) {
          clonedAttachments.push({
            id: cloned.prepared.id,
            name: cloned.prepared.originalName,
            originalName: cloned.prepared.originalName,
            storageName: cloned.prepared.storageName,
            mimeType: cloned.prepared.mimeType,
            sizeBytes: cloned.prepared.sizeBytes,
            sizeLabel: cloned.prepared.sizeLabel,
            kind: cloned.prepared.kind,
            sha256: cloned.prepared.sha256,
            pendingUpload: cloned.prepared,
          });
        } else if (cloned.metadataOnly) {
          clonedAttachments.push(cloned.metadataOnly);
        }
      }

      await handleCreateTask({
        title: `${task.title} (copia)`,
        notes: task.notes,
        completed: false,
        dueDate: task.dueDate,
        dueTime: task.dueTime,
        reminder: task.reminder,
        listId: task.listId,
        priority: task.priority,
        recurrence: task.recurrence,
        subtasks: task.subtasks,
        attachments: clonedAttachments,
      });
    } catch (err) {
      if (err instanceof AttachmentError) {
        showToast(err.message);
        return;
      }
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleDownloadAttachment = async (att: Attachment) => {
    if (!user) {
      showToast('Sessione scaduta. Effettua nuovamente il login con Google.');
      return;
    }
    if (downloadingAttachmentIds[att.id] || removingAttachmentIds[att.id]) {
      return;
    }

    const displayName = att.originalName ?? att.name;
    setDownloadingAttachmentIds((prev) => ({ ...prev, [att.id]: true }));
    setAttachmentDownloadErrors((prev) => {
      if (!(att.id in prev)) return prev;
      const next = { ...prev };
      delete next[att.id];
      return next;
    });

    try {
      const retrieved = await downloadAttachment(att, user.uid);
      showToast(`Download avviato: ${retrieved.originalName}`);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : `Impossibile scaricare "${displayName}".`;
      setAttachmentDownloadErrors((prev) => ({ ...prev, [att.id]: message }));
      showToast(message);
    } finally {
      setDownloadingAttachmentIds((prev) => {
        if (!(att.id in prev)) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
    }
  };

  const handleAddAttachment = async (
    task: Task,
    att: Attachment,
    options?: AddAttachmentWorkflowOptions
  ) => {
    if (!user) {
      const sessionErr = new AttachmentError(
        'SESSION_EXPIRED',
        'Sessione scaduta. Effettua nuovamente il login con Google.'
      );
      showToast(sessionErr.message);
      throw sessionErr;
    }
    try {
      await addAttachmentToTaskInFirestore(user.uid, task, att, options);
      showToast(`Allegato "${att.originalName ?? att.name}" aggiunto`);
    } catch (err) {
      if (err instanceof AttachmentError && err.code === 'CANCELED') {
        showToast('Caricamento allegato annullato');
        throw err;
      }
      showToast(
        err instanceof Error
          ? err.message
          : `Impossibile caricare "${att.originalName ?? att.name}".`
      );
      throw err;
    }
  };

  const handleRemoveAttachment = async (task: Task, attId: string) => {
    if (!user) return;
    setRemovingAttachmentIds((prev) => ({ ...prev, [attId]: true }));
    setAttachmentDownloadErrors((prev) => {
      if (!(attId in prev)) return prev;
      const next = { ...prev };
      delete next[attId];
      return next;
    });
    try {
      await removeAttachmentFromTaskInFirestore(user.uid, task, attId);
      showToast('Allegato rimosso');
    } catch (err) {
      if (err instanceof AttachmentError) {
        showToast(err.message);
        return;
      }
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setRemovingAttachmentIds((prev) => {
        if (!(attId in prev)) return prev;
        const next = { ...prev };
        delete next[attId];
        return next;
      });
    }
  };

  const handleRescheduleOverdueToToday = async () => {
    if (!user) return;
    const overdueIds = tasks.filter((t) => isOverdue(t, now)).map((t) => t.id);
    try {
      await rescheduleOverdueTasksInFirestore(user.uid, overdueIds);
      showToast('Attività scadute riprogrammate a oggi');
    } catch (err) {
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleInlineAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inlineSubmitting) return;
    const raw = inlineTitle.trim();
    if (!raw) return;

    const defaultDueDate =
      destination.kind === 'smart' && destination.id === 'inbox'
        ? null
        : todayIso;
    const defaultListId =
      destination.kind === 'list' ? destination.id : null;

    const { cleanedTitle, recurrence: detected } = detectNaturalRecurrence(
      raw,
      defaultDueDate
    );
    const finalRecurrence =
      inlineRecurrence.type !== 'none'
        ? inlineRecurrence
        : detected ?? buildRecurrenceLabel('none');

    setInlineSubmitting(true);
    const controller = new AbortController();
    inlineAbortRef.current = controller;
    const batch = attachmentUploadManager.beginExternalUploadBatch(
      'inline-add',
      inlineAttachments,
      () => controller.abort()
    );

    try {
      await handleCreateTask(
        {
          title: cleanedTitle || raw,
          notes: '',
          completed: false,
          dueDate: defaultDueDate,
          listId: defaultListId,
          priority: 'none',
          recurrence: finalRecurrence,
          subtasks: [],
          attachments: inlineAttachments,
        },
        {
          signal: controller.signal,
          onAttachmentProgress: (attId, progress) =>
            batch.setProgress(attId, progress),
          onAttachmentPhase: (attId, phase, err) =>
            batch.setPhase(attId, phase, err),
        }
      );

      batch.clearBatchJobs();
      setInlineTitle('');
      setInlineRecurrence(buildRecurrenceLabel('none'));
      setInlineAttachments([]);
      setShowInlineRecurrenceMenu(false);
    } catch (err) {
      batch.finalizeUnsettledAsError(err);
      // Toast already surfaced by handleCreateTask; keep draft so user can retry or remove attachment
    } finally {
      if (inlineAbortRef.current === controller) {
        inlineAbortRef.current = null;
      }
      setInlineSubmitting(false);
    }
  };

  const handleInlineFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const preparedList: Attachment[] = [];
    for (const file of Array.from(fileList)) {
      try {
        const prepared = await prepareAttachmentFile(file);
        preparedList.push({
          id: prepared.id,
          name: prepared.originalName,
          originalName: prepared.originalName,
          storageName: prepared.storageName,
          mimeType: prepared.mimeType,
          sizeBytes: prepared.sizeBytes,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          sha256: prepared.sha256,
          pendingUpload: prepared,
        });
      } catch (err) {
        showToast(
          err instanceof Error
            ? err.message
            : `Impossibile allegare "${file.name}".`
        );
      }
    }
    if (preparedList.length > 0) {
      setInlineAttachments((prev) => [...prev, ...preparedList]);
    }
  };

  const handleAddList = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const validation = validateListName(newListName, lists);
    if (!validation.valid) {
      showToast(validation.error || 'Nome lista non valido.');
      return;
    }
    try {
      const id = await createTaskListInFirestore(
        user.uid,
        validation.sanitizedName,
        newListColor,
        lists.length
      );
      setNewListName('');
      setAddingList(false);
      setDestination({ kind: 'list', id });
      showToast(`Lista "${validation.sanitizedName}" creata`);
    } catch (err) {
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleRenameList = React.useCallback(
    async (listId: string, nextName: string) => {
      if (!user) {
        throw new Error('Devi effettuare l’accesso per rinominare una lista.');
      }
      const sanitized = await renameTaskListInFirestore(
        user.uid,
        listId,
        nextName,
        lists
      );
      setLists((prev) =>
        prev.map((lst) =>
          lst.id === listId ? { ...lst, name: sanitized } : lst
        )
      );
      showToast(`Lista rinominata in "${sanitized}"`);
    },
    [user, lists, showToast]
  );

  // Close open list contextual menu on Escape or outside click
  React.useEffect(() => {
    if (!openListMenuKey) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenListMenuKey(null);
      }
    };
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-list-context-menu]')) return;
      setOpenListMenuKey(null);
    };
    window.addEventListener('keydown', handleKey);
    window.addEventListener('mousedown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('mousedown', handlePointerDown);
    };
  }, [openListMenuKey]);

  const handleToggleTheme = async () => {
    const nextDark = !darkMode;
    setDarkMode(nextDark);
    setShowProfileMenu(false);
    setShowMobileMoreMenu(false);
    if (user) {
      try {
        await updatePreferencesInFirestore(user.uid, {
          theme: nextDark ? 'dark' : 'light',
        });
      } catch (err) {
        setAsyncError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  const handleSetSortMode = async (mode: SortMode) => {
    setSortMode(mode);
    if (user) {
      try {
        await updatePreferencesInFirestore(user.uid, { defaultSort: mode });
      } catch (err) {
        setAsyncError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  const isViewCollapsed = React.useCallback(
    (platform: 'desktop' | 'mobile', viewId: string) =>
      Boolean(collapsedViews[getViewCollapseKey(platform, viewId)]),
    [collapsedViews]
  );

  const handleToggleCollapseView = React.useCallback(
    (platform: 'desktop' | 'mobile', viewId: string) => {
      if (!user) return;
      const viewKey = getViewCollapseKey(platform, viewId);
      setCollapsedViews((prev) => {
        const next = setCollapsedStateForView(prev, viewKey, !prev[viewKey]);
        writeLocalCollapsedViews(user.uid, next);
        void updatePreferencesInFirestore(user.uid, {
          collapsedCompletedViews: next,
        }).catch(() => undefined);
        return next;
      });
    },
    [user]
  );

  const handleResetDemo = async () => {
    if (!user) return;
    setShowProfileMenu(false);
    setShowMobileMoreMenu(false);
    try {
      setAttachmentsByTaskId({});
      await resetDemoDataInFirestore(user.uid);
      setSelectedTaskId('task-today-1');
      setDestination({ kind: 'smart', id: 'oggi' });
      setMobileTab('oggi');
      setSearchQuery('');
      setFilterMode('all');
      setSortMode('manual');
      showToast('Dati iniziali ripristinati su Firestore');
    } catch (err) {
      setAsyncError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  // Helper to sort & filter task arrays
  const applyFilterAndSort = React.useCallback(
    (list: Task[]) => {
      let filtered = list;
      const q = searchQuery.trim().toLowerCase();
      if (q) {
        filtered = filtered.filter((t) => {
          const listName =
            lists.find((l) => l.id === t.listId)?.name.toLowerCase() ?? '';
          return (
            t.title.toLowerCase().includes(q) ||
            t.notes.toLowerCase().includes(q) ||
            listName.includes(q) ||
            t.attachments.some((a) => a.name.toLowerCase().includes(q))
          );
        });
      }
      if (filterMode === 'with-attachments') {
        filtered = filtered.filter(
          (t) => Math.max(t.attachments.length, t.attachmentCount ?? 0) > 0
        );
      } else if (filterMode === 'recurring') {
        filtered = filtered.filter((t) => t.recurrence.type !== 'none');
      } else if (filterMode === 'high-priority') {
        filtered = filtered.filter((t) => t.priority === 'high');
      }

      if (sortMode === 'manual') return filtered;
      return [...filtered].sort((a, b) => {
        if (sortMode === 'time') {
          return (a.dueTime ?? '99:99').localeCompare(b.dueTime ?? '99:99');
        }
        if (sortMode === 'priority') {
          return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        }
        return a.title.localeCompare(b.title, 'it');
      });
    },
    [searchQuery, filterMode, sortMode, lists]
  );

  // Desktop center view title & sections
  const currentViewTitle = React.useMemo(() => {
    if (searchQuery.trim()) return `Ricerca: "${searchQuery.trim()}"`;
    if (destination.kind === 'smart') {
      switch (destination.id) {
        case 'oggi':
          return 'Oggi';
        case 'prossimi-7':
          return 'Prossimi 7 giorni';
        case 'inbox':
          return 'Posta in arrivo';
        case 'ricorrenti':
          return 'Ricorrenti';
      }
    }
    return lists.find((l) => l.id === destination.id)?.name ?? 'Lista';
  }, [destination, lists, searchQuery]);

  // Task collections for Oggi view (shared by Desktop Oggi & Mobile Oggi)
  const overdueTasks = React.useMemo(
    () => applyFilterAndSort(tasks.filter((t) => isOverdue(t, now))),
    [tasks, applyFilterAndSort, now]
  );
  const todayActiveTasks = React.useMemo(
    () =>
      applyFilterAndSort(
        tasks.filter((t) => !t.completed && !isOverdue(t, now) && t.dueDate === todayIso)
      ),
    [tasks, applyFilterAndSort, todayIso, now]
  );
  const todayCompletedTasks = React.useMemo(
    () =>
      applyFilterAndSort(
        tasks.filter(
          (t) =>
            t.completed &&
            (t.completedAt === todayIso || t.dueDate === todayIso)
        )
      ),
    [tasks, applyFilterAndSort, todayIso]
  );

  // Summary metrics for Mobile Oggi bar
  const todayRemainingCount = overdueTasks.length + todayActiveTasks.length;
  const todayCompletedCount = todayCompletedTasks.length;
  const todayTotalCount = todayRemainingCount + todayCompletedCount;
  const todayProgressPct =
    todayTotalCount > 0
      ? Math.round((todayCompletedCount / todayTotalCount) * 100)
      : 0;

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? null;
  const mobileDetailTask = tasks.find((t) => t.id === mobileDetailTaskId) ?? null;

  const notificationTasks = React.useMemo(
    () =>
      tasks.filter(
        (t) =>
          !t.completed &&
          (isOverdue(t, now) || (t.dueDate === todayIso && Boolean(t.reminder)))
      ),
    [tasks, now, todayIso]
  );

  const next7Days = React.useMemo(
    () => Array.from({ length: 7 }, (_, i) => addDaysIso(todayIso, i)),
    [todayIso]
  );

  const mobileHeaderTitle = React.useMemo(() => {
    if (mobileTab === 'oggi') return 'Oggi';
    if (mobileTab === 'calendario') return 'Calendario';
    if (mobileTab === 'ricorrenti') return 'Ricorrenti';
    if (mobileSelectedListId === 'inbox') return 'Posta in arrivo';
    if (mobileSelectedListId) {
      return lists.find((l) => l.id === mobileSelectedListId)?.name ?? 'Liste';
    }
    return 'Liste';
  }, [mobileTab, mobileSelectedListId, lists]);

  const listLookup = React.useCallback(
    (listId: string | null) => lists.find((l) => l.id === listId) ?? null,
    [lists]
  );

  if (!authReady) {
    return (
      <div className="min-h-screen bg-app-surface text-app-on-surface flex items-center justify-center p-gutter-xl">
        <div className="flex items-center gap-gutter-md text-app-on-surface-variant font-label text-label-lg">
          <Icon name="sync" size={20} className="animate-spin text-app-primary" />
          <span>Connessione a TempoList...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGateScreen
        loading={authLoading}
        error={authError}
        onSignIn={handleSignIn}
      />
    );
  }

  const userDisplayName = user.displayName || 'Utente TempoList';
  const userInitial = userDisplayName.charAt(0).toUpperCase();

  if (mobileDetailTask) {
    return (
      <>
        <MobileTaskDetail
          task={mobileDetailTask}
          backLabel={mobileHeaderTitle}
          lists={lists}
          onBack={() => setMobileDetailTaskId(null)}
          onUpdateTask={handleUpdateTask}
          onToggleComplete={handleToggleComplete}
          onDeleteTask={handleDeleteTask}
          onDeleteSeries={handleDeleteSeries}
          onDownloadAttachment={handleDownloadAttachment}
          onAddAttachment={handleAddAttachment}
          onRemoveAttachment={handleRemoveAttachment}
          downloadingAttachmentIds={downloadingAttachmentIds}
          removingAttachmentIds={removingAttachmentIds}
          attachmentDownloadErrors={attachmentDownloadErrors}
        />
        {toastMessage && (
          <div
            role="status"
            className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 max-w-[calc(100vw-2rem)] px-4 py-2.5 rounded-md bg-app-inverse-surface text-app-inverse-on-surface font-label text-label-lg shadow-lg text-center"
          >
            {toastMessage}
          </div>
        )}
      </>
    );
  }

  return (
    <div className="min-h-screen bg-app-surface text-app-on-surface font-body">
      {/* =====================================================================
          DESKTOP 3-COLUMN WORKSPACE (lg+)
         ===================================================================== */}
      <div className="hidden lg:grid lg:grid-cols-[240px_1fr_380px] min-h-screen bg-app-surface">
        {/* Left Navigation Rail */}
        <aside className="bg-app-surface-container-low border-r border-app-outline-variant p-gutter-lg flex flex-col justify-between gap-gutter-xl min-h-screen sticky top-0 max-h-screen overflow-y-auto">
          <div className="flex flex-col gap-gutter-xl">
            {/* Brand & Notifications */}
            <div className="flex items-center justify-between gap-gutter-sm relative">
              <div className="flex items-center gap-gutter-sm">
                <div className="w-8 h-8 rounded bg-app-primary text-app-on-primary flex items-center justify-center">
                  <Icon name="check_circle" size={18} filled />
                </div>
                <span className="font-headline text-title-lg text-app-on-surface whitespace-nowrap">
                  TempoList
                </span>
              </div>
              <button
                type="button"
                aria-label="Notifiche"
                onClick={() => setShowNotifications((p) => !p)}
                className="relative inline-flex items-center justify-center w-9 h-9 rounded text-app-on-surface-variant hover:bg-app-surface-container hover:text-app-on-surface transition-colors cursor-pointer"
              >
                <Icon name="notifications" size={18} />
                {overdueCount > 0 ? (
                  <span
                    aria-label={`${overdueCount} attività scadute`}
                    className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-app-error text-app-on-error font-mono text-[10px] flex items-center justify-center tabular-nums"
                  >
                    {overdueCount > 99 ? '99+' : overdueCount}
                  </span>
                ) : (
                  notificationTasks.length > 0 && (
                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-app-primary" />
                  )
                )}
              </button>

              {showNotifications && (
                <div className="absolute left-0 top-full mt-2 z-30 w-64 p-gutter-md rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col gap-gutter-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-title text-label-lg text-app-on-surface">
                      Promemoria ({notificationTasks.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowNotifications(false)}
                      className="text-app-on-surface-variant hover:text-app-on-surface cursor-pointer"
                    >
                      <Icon name="close" size={16} />
                    </button>
                  </div>
                  {notificationTasks.length === 0 ? (
                    <p className="font-body text-label-md text-app-on-surface-variant">
                      Nessun promemoria attivo.
                    </p>
                  ) : (
                    <div className="flex flex-col divide-y divide-app-outline-variant/50 max-h-60 overflow-y-auto">
                      {notificationTasks.map((nt) => {
                        const dueLabel = formatTaskDueDateTime(nt.dueDate, nt.dueTime);
                        return (
                          <button
                            key={nt.id}
                            type="button"
                            onClick={() => {
                              setSelectedTaskId(nt.id);
                              setShowNotifications(false);
                            }}
                            className="py-2 text-left hover:bg-app-surface-container-low rounded px-1 cursor-pointer"
                          >
                            <p className="font-title text-label-md text-app-on-surface truncate">
                              {nt.title}
                            </p>
                            <p className="font-label text-label-md text-app-error tabular-nums truncate">
                              {isOverdue(nt, now)
                                ? dueLabel
                                  ? `Scaduta · ${dueLabel}`
                                  : 'Scaduta'
                                : [dueLabel, nt.reminder].filter(Boolean).join(' • ')}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setShowNotifications(false);
                      setShowNotificationSettings(true);
                    }}
                    className="pt-2 border-t border-app-outline-variant text-left font-label text-label-md text-app-primary hover:underline flex items-center justify-between cursor-pointer"
                  >
                    <span>Impostazioni notifiche</span>
                    <Icon name="tune" size={15} />
                  </button>
                </div>
              )}
            </div>

            {/* Search */}
            <label className="flex flex-col gap-gutter-xs">
              <div className="relative flex items-center">
                <Icon
                  name="search"
                  size={16}
                  className="text-app-outline absolute left-gutter-md pointer-events-none"
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Cerca attività o file..."
                  className="w-full pl-9 pr-gutter-md py-gutter-xs rounded border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface placeholder:text-app-outline font-body text-body-md focus:border-app-primary focus:ring-1 focus:ring-app-primary focus:outline-none transition-colors"
                />
              </div>
            </label>

            {/* Primary Smart Views */}
            <nav aria-label="Viste principali" className="flex flex-col gap-gutter-xs">
              {(
                [
                  { id: 'oggi', label: 'Oggi', icon: 'today', count: counts.oggi },
                  {
                    id: 'prossimi-7',
                    label: 'Prossimi 7 giorni',
                    icon: 'date_range',
                    count: counts.prossimi7,
                  },
                  {
                    id: 'inbox',
                    label: 'Posta in arrivo',
                    icon: 'inbox',
                    count: counts.inbox,
                  },
                  {
                    id: 'ricorrenti',
                    label: 'Ricorrenti',
                    icon: 'repeat',
                    count: counts.ricorrenti,
                  },
                ] as const
              ).map((item) => {
                const active =
                  !searchQuery.trim() &&
                  destination.kind === 'smart' &&
                  destination.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setDestination({ kind: 'smart', id: item.id });
                    }}
                    className={`flex items-center justify-between px-gutter-md py-gutter-sm rounded font-label text-label-lg transition-colors duration-100 cursor-pointer ${
                      active
                        ? 'bg-app-primary-container text-app-on-primary-container'
                        : 'text-app-on-surface-variant hover:bg-app-surface-container hover:text-app-on-surface'
                    }`}
                  >
                    <span className="flex items-center gap-gutter-md truncate">
                      <Icon name={item.icon} size={18} filled={active} />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="font-mono text-mono-sm tabular-nums shrink-0">
                      {item.count}
                    </span>
                  </button>
                );
              })}
            </nav>

            {/* Custom Lists */}
            <div className="flex flex-col gap-gutter-sm">
              <div className="flex items-center justify-between px-gutter-md">
                <span className="font-label text-label-md text-app-on-surface-variant">
                  Liste
                </span>
                <button
                  type="button"
                  aria-label="Aggiungi lista"
                  onClick={() => setAddingList((p) => !p)}
                  className="text-app-outline hover:text-app-on-surface cursor-pointer"
                >
                  <Icon name="add" size={16} />
                </button>
              </div>

              {addingList && (
                <form
                  onSubmit={handleAddList}
                  className="px-gutter-sm py-gutter-sm rounded bg-app-surface-container-lowest border border-app-outline-variant flex flex-col gap-2"
                >
                  <input
                    type="text"
                    autoFocus
                    maxLength={LIST_NAME_MAX_LENGTH}
                    value={newListName}
                    onChange={(e) => setNewListName(e.target.value)}
                    placeholder="Nome lista..."
                    className="w-full px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-low text-body-md text-app-on-surface focus:border-app-primary focus:outline-none"
                  />
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      {(['primary', 'success', 'warning', 'tertiary', 'error'] as const).map(
                        (c) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => setNewListColor(c)}
                            aria-label={`Colore ${c}`}
                            className={`w-4 h-4 rounded-full cursor-pointer ${
                              getListColorClasses(c).dot
                            } ${
                              newListColor === c
                                ? 'ring-2 ring-offset-1 ring-app-primary'
                                : ''
                            }`}
                          />
                        )
                      )}
                    </div>
                    <button
                      type="submit"
                      className="px-2.5 py-1 rounded bg-app-primary text-app-on-primary text-label-md cursor-pointer"
                    >
                      Crea
                    </button>
                  </div>
                </form>
              )}

              <nav
                aria-label="Liste personali e lavoro"
                className="flex flex-col gap-gutter-xs"
              >
                {lists.map((lst) => {
                  const active =
                    !searchQuery.trim() &&
                    destination.kind === 'list' &&
                    destination.id === lst.id;
                  const colorCls = getListColorClasses(lst.color);
                  const menuKey = `sidebar:${lst.id}`;
                  const menuOpen = openListMenuKey === menuKey;
                  return (
                    <div
                      key={lst.id}
                      data-list-context-menu
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setOpenListMenuKey(menuOpen ? null : menuKey);
                      }}
                      className={`group relative flex items-center justify-between rounded transition-colors duration-100 ${
                        active
                          ? 'bg-app-primary-container text-app-on-primary-container font-medium'
                          : 'text-app-on-surface hover:bg-app-surface-container'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setDestination({ kind: 'list', id: lst.id });
                        }}
                        className="flex-1 min-w-0 flex items-center justify-between pl-gutter-md pr-1 py-gutter-xs font-body text-body-md text-left cursor-pointer"
                      >
                        <span className="flex items-center gap-gutter-md truncate">
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${colorCls.dot}`}
                          />
                          <span className="truncate">{lst.name}</span>
                        </span>
                        <span className="font-mono text-mono-sm text-app-on-surface-variant tabular-nums shrink-0 ml-2">
                          {counts.byList[lst.id] ?? 0}
                        </span>
                      </button>

                      <button
                        type="button"
                        aria-label={`Menu opzioni per ${lst.name}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenListMenuKey(menuOpen ? null : menuKey);
                        }}
                        className={`mr-1.5 w-6 h-6 rounded inline-flex items-center justify-center shrink-0 transition-opacity cursor-pointer ${
                          menuOpen
                            ? 'opacity-100 bg-app-surface-container text-app-on-surface'
                            : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-app-on-surface-variant hover:bg-app-surface-container hover:text-app-on-surface'
                        }`}
                      >
                        <Icon name="more_horiz" size={16} />
                      </button>

                      {menuOpen && (
                        <div
                          role="menu"
                          className="absolute right-1 top-full mt-1 z-30 w-44 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenListMenuKey(null);
                              setRenamingListId(lst.id);
                            }}
                            className="px-3 py-2 text-left font-body text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                          >
                            <Icon name="edit" size={16} />
                            <span>Rinomina lista</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </nav>
            </div>
          </div>

          {/* Profile & PWA Install footer */}
          <div className="flex flex-col gap-gutter-md">
            <PWAInstallButton
              pwa={pwa}
              variant="sidebar"
              onInstalledToast={showToast}
            />
            <div className="pt-gutter-md border-t border-app-outline-variant relative">
              <button
                type="button"
                onClick={() => setShowProfileMenu((p) => !p)}
                className="w-full flex items-center gap-gutter-md text-left hover:bg-app-surface-container rounded p-1.5 -m-1.5 transition-colors cursor-pointer"
              >
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={userDisplayName}
                    referrerPolicy="no-referrer"
                    className="w-8 h-8 rounded-full object-cover shrink-0"
                  />
                ) : (
                  <div className="w-8 h-8 rounded-full bg-app-secondary-container text-app-on-secondary-container flex items-center justify-center font-title text-label-lg shrink-0">
                    {userInitial}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <p className="font-title text-label-lg text-app-on-surface truncate">
                    {userDisplayName}
                  </p>
                  <p className="font-label text-label-md text-app-on-surface-variant truncate">
                    {!isOnline
                      ? 'Offline (cache locale)'
                      : syncReady
                      ? 'Sincronizzato'
                      : 'Sincronizzazione...'}
                  </p>
                </div>
                <Icon
                  name="unfold_more"
                  size={16}
                  className="text-app-on-surface-variant"
                />
              </button>

              {showProfileMenu && (
                <div className="absolute bottom-full left-0 right-0 mb-2 z-30 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col">
                  <button
                    type="button"
                    onClick={() => {
                      setShowProfileMenu(false);
                      setShowNotificationSettings(true);
                    }}
                    className="px-3 py-2 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                  >
                    <Icon name="notifications_active" size={16} />
                    <span>Notifiche e PWA</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleToggleTheme}
                    className="px-3 py-2 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                  >
                    <Icon name={darkMode ? 'light_mode' : 'dark_mode'} size={16} />
                    <span>{darkMode ? 'Tema chiaro' : 'Tema scuro'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleResetDemo}
                    className="px-3 py-2 text-left text-body-md text-app-on-surface-variant hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                  >
                    <Icon name="restart_alt" size={16} />
                    <span>Ripristina dati demo</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleSignOut}
                    className="px-3 py-2 text-left text-body-md text-app-error hover:bg-app-surface-container flex items-center gap-2 cursor-pointer border-t border-app-outline-variant/60"
                  >
                    <Icon name="logout" size={16} />
                    <span>Esci</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </aside>

        {/* Center Task List Pane */}
        <main className="bg-app-surface-container-lowest border-r border-app-outline-variant flex flex-col min-h-screen">
          {/* Sticky Top Header */}
          <header className="sticky top-0 z-10 bg-app-surface-container-lowest border-b border-app-outline-variant px-gutter-xl py-gutter-lg flex items-center justify-between gap-gutter-md">
            <div className="flex items-baseline gap-gutter-md min-w-0">
              <h1 className="font-headline text-headline-lg text-app-on-surface truncate">
                {currentViewTitle}
              </h1>
              {!searchQuery.trim() && destination.kind === 'list' && (
                <div className="relative self-center shrink-0" data-list-context-menu>
                  <button
                    type="button"
                    aria-label={`Opzioni lista ${currentViewTitle}`}
                    aria-haspopup="menu"
                    aria-expanded={openListMenuKey === `header:${destination.id}`}
                    onClick={() =>
                      setOpenListMenuKey((prev) =>
                        prev === `header:${destination.id}`
                          ? null
                          : `header:${destination.id}`
                      )
                    }
                    className="inline-flex items-center justify-center w-8 h-8 rounded text-app-on-surface-variant hover:bg-app-surface-container hover:text-app-on-surface transition-colors cursor-pointer"
                  >
                    <Icon name="more_horiz" size={18} />
                  </button>
                  {openListMenuKey === `header:${destination.id}` && (
                    <div
                      role="menu"
                      className="absolute left-0 top-full mt-1 z-30 w-44 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenListMenuKey(null);
                          setRenamingListId(destination.id);
                        }}
                        className="px-3 py-2 text-left font-body text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                      >
                        <Icon name="edit" size={16} />
                        <span>Rinomina lista</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
              <span className="font-label text-label-lg text-app-on-surface-variant tabular-nums whitespace-nowrap shrink-0">
                {headerDateLabel}
              </span>
              {!isOnline && (
                <span className="px-2 py-0.5 rounded bg-app-warning-container text-app-on-warning-container font-label text-label-md whitespace-nowrap shrink-0">
                  Offline
                </span>
              )}
            </div>
            <div className="flex items-center gap-gutter-sm shrink-0 relative">
              <button
                type="button"
                onClick={() => setDesktopModalOpen(true)}
                className="inline-flex items-center justify-center gap-gutter-sm px-gutter-md py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-lg whitespace-nowrap hover:opacity-90 transition-colors cursor-pointer"
              >
                <Icon name="add" size={18} />
                <span>Nuova attività</span>
              </button>
              <button
                type="button"
                aria-label="Ordina e filtra"
                onClick={() => setShowSortPopover((p) => !p)}
                className={`inline-flex items-center justify-center w-9 h-9 rounded transition-colors cursor-pointer ${
                  filterMode !== 'all' || sortMode !== 'manual'
                    ? 'bg-app-primary-container text-app-on-primary-container'
                    : 'text-app-on-surface-variant hover:bg-app-surface-container'
                }`}
              >
                <Icon name="tune" size={20} />
              </button>

              {showSortPopover && (
                <div className="absolute right-0 top-full mt-2 z-20 w-56 p-gutter-md rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col gap-gutter-md">
                  <div className="flex flex-col gap-1">
                    <span className="font-label text-label-md text-app-on-surface-variant">
                      Ordina per
                    </span>
                    {(
                      [
                        { id: 'manual', label: 'Predefinito' },
                        { id: 'time', label: 'Orario' },
                        { id: 'priority', label: 'Priorità' },
                        { id: 'title', label: 'Titolo A-Z' },
                      ] as const
                    ).map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => handleSetSortMode(s.id)}
                        className={`px-2 py-1.5 rounded text-left text-body-md flex items-center justify-between cursor-pointer ${
                          sortMode === s.id
                            ? 'bg-app-primary-container text-app-on-primary-container'
                            : 'text-app-on-surface hover:bg-app-surface-container'
                        }`}
                      >
                        <span>{s.label}</span>
                        {sortMode === s.id && <Icon name="check" size={15} />}
                      </button>
                    ))}
                  </div>
                  <div className="pt-2 border-t border-app-outline-variant flex flex-col gap-1">
                    <span className="font-label text-label-md text-app-on-surface-variant">
                      Filtra
                    </span>
                    {(
                      [
                        { id: 'all', label: 'Tutte le attività' },
                        { id: 'with-attachments', label: 'Con allegati' },
                        { id: 'recurring', label: 'Solo ricorrenti' },
                        { id: 'high-priority', label: 'Priorità alta' },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setFilterMode(f.id)}
                        className={`px-2 py-1.5 rounded text-left text-body-md flex items-center justify-between cursor-pointer ${
                          filterMode === f.id
                            ? 'bg-app-primary-container text-app-on-primary-container'
                            : 'text-app-on-surface hover:bg-app-surface-container'
                        }`}
                      >
                        <span>{f.label}</span>
                        {filterMode === f.id && <Icon name="check" size={15} />}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </header>

          {/* Inline Quick Add Bar */}
          <div className="px-gutter-xl pt-gutter-lg pb-gutter-sm relative flex flex-col gap-2">
            <form
              onSubmit={handleInlineAddSubmit}
              className="flex flex-col gap-2 px-gutter-md py-gutter-sm rounded border border-app-outline-variant bg-app-surface-container-low focus-within:border-app-primary focus-within:bg-app-surface-container-lowest transition-colors"
            >
              <div className="flex items-center gap-gutter-md">
                <Icon
                  name={inlineSubmitting ? 'sync' : 'add_circle'}
                  size={20}
                  className={`text-app-primary ${inlineSubmitting ? 'animate-spin' : ''}`}
                />
                <input
                  type="text"
                  disabled={inlineSubmitting}
                  value={inlineTitle}
                  onChange={(e) => setInlineTitle(e.target.value)}
                  placeholder={`Aggiungi attività in "${currentViewTitle}" (es. Pagare bolletta ogni mese)...`}
                  className="w-full bg-transparent border-none p-0 font-body text-body-md text-app-on-surface placeholder:text-app-outline focus:ring-0 focus:outline-none disabled:opacity-60"
                />
                <div className="flex items-center gap-gutter-xs shrink-0">
                  {inlineSubmitting ? (
                    <button
                      type="button"
                      onClick={() => inlineAbortRef.current?.abort()}
                      className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-md text-app-on-surface hover:bg-app-surface-container cursor-pointer"
                    >
                      Annulla
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-label="Imposta ricorrenza"
                        onClick={() => setShowInlineRecurrenceMenu((p) => !p)}
                        className={`p-1.5 rounded cursor-pointer transition-colors ${
                          inlineRecurrence.type !== 'none'
                            ? 'bg-app-primary-container text-app-on-primary-container'
                            : 'text-app-on-surface-variant hover:bg-app-surface-container hover:text-app-primary'
                        }`}
                      >
                        <Icon name="repeat" size={18} />
                      </button>
                      <button
                        type="button"
                        aria-label="Allega file"
                        onClick={() => inlineFileInputRef.current?.click()}
                        className={`p-1.5 rounded cursor-pointer transition-colors ${
                          inlineAttachments.length > 0
                            ? 'bg-app-primary-container text-app-on-primary-container'
                            : 'text-app-on-surface-variant hover:bg-app-surface-container hover:text-app-primary'
                        }`}
                      >
                        <Icon name="attach_file" size={18} />
                      </button>
                    </>
                  )}
                  <input
                    ref={inlineFileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      void handleInlineFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </div>
              </div>

              {(inlineRecurrence.type !== 'none' || inlineAttachments.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5 pl-8">
                  {inlineRecurrence.type !== 'none' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-app-primary-container text-app-on-primary-container font-label text-label-md">
                      <Icon name="repeat" size={13} />
                      {inlineRecurrence.label}
                      <button
                        type="button"
                        disabled={inlineSubmitting}
                        onClick={() => setInlineRecurrence(buildRecurrenceLabel('none'))}
                        className="ml-0.5 cursor-pointer disabled:opacity-40"
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </span>
                  )}
                  {inlineAttachments.map((att) => (
                    <span
                      key={att.id}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-app-secondary-container text-app-on-secondary-container font-label text-label-md"
                    >
                      <Icon name="description" size={13} />
                      {att.name}
                      <button
                        type="button"
                        disabled={inlineSubmitting}
                        onClick={() =>
                          setInlineAttachments((prev) =>
                            prev.filter((a) => a.id !== att.id)
                          )
                        }
                        className="ml-0.5 cursor-pointer disabled:opacity-40"
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </form>

            {inlineUploadJobs.length > 0 && (
              <AttachmentUploadStatusList
                jobs={inlineUploadJobs}
                compact
                onCancel={(jobId) => attachmentUploadManager.cancelJob(jobId)}
                onRetry={() => undefined}
                onDismiss={(jobId) => attachmentUploadManager.dismissJob(jobId)}
              />
            )}

            {showInlineRecurrenceMenu && (
              <div className="mt-2 p-2 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-md flex flex-wrap gap-1.5">
                {(
                  [
                    buildRecurrenceRule('none'),
                    buildRecurrenceRule('daily'),
                    buildRecurrenceRule('weekly', { weekdays: [0] }),
                    buildRecurrenceRule('weekly', { interval: 2, weekdays: [0] }),
                    buildRecurrenceRule('monthly', { dayOfMonth: 1 }),
                    buildRecurrenceRule('yearly'),
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setInlineRecurrence(preset);
                      setShowInlineRecurrenceMenu(false);
                    }}
                    className={`px-3 py-1 rounded-full font-label text-label-md cursor-pointer ${
                      inlineRecurrence.label === preset.label
                        ? 'bg-app-primary text-app-on-primary'
                        : 'bg-app-surface-container text-app-on-surface hover:bg-app-primary-container'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Task Sections */}
          <div className="px-gutter-xl py-gutter-md flex flex-col gap-gutter-xl flex-1">
            {!syncReady ? (
              <div className="flex flex-col gap-gutter-sm">
                <div className="h-14 rounded-md bg-app-surface-container-low animate-pulse" />
                <div className="h-14 rounded-md bg-app-surface-container-low animate-pulse" />
                <div className="h-14 rounded-md bg-app-surface-container-low animate-pulse" />
              </div>
            ) : searchQuery.trim() ? (
              <DesktopSearchResults
                tasks={applyFilterAndSort(tasks)}
                listLookup={listLookup}
                selectedTaskId={selectedTaskId}
                now={now}
                onSelect={setSelectedTaskId}
                onToggleComplete={handleToggleComplete}
                completedCollapsed={isViewCollapsed('desktop', 'search')}
                onToggleCompletedCollapse={() =>
                  handleToggleCollapseView('desktop', 'search')
                }
              />
            ) : destination.kind === 'smart' && destination.id === 'oggi' ? (
              <>
                {/* Section: Scadute */}
                {overdueTasks.length > 0 && (
                  <section className="flex flex-col gap-gutter-sm">
                    <div className="flex items-center justify-between">
                      <h2 className="font-title text-label-md text-app-error uppercase tracking-wide tabular-nums">
                        Scadute ({overdueTasks.length})
                      </h2>
                      <button
                        type="button"
                        onClick={handleRescheduleOverdueToToday}
                        className="font-label text-label-md text-app-primary hover:underline cursor-pointer"
                      >
                        Riprogramma a oggi
                      </button>
                    </div>
                    <div className="flex flex-col divide-y divide-app-outline-variant/50">
                      {overdueTasks.map((t) => (
                        <DesktopTaskRow
                          key={t.id}
                          task={t}
                          list={listLookup(t.listId)}
                          selected={selectedTaskId === t.id}
                          variant="overdue"
                          now={now}
                          onSelect={() => setSelectedTaskId(t.id)}
                          onToggleComplete={() => handleToggleComplete(t.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {/* Section: Oggi */}
                <section className="flex flex-col gap-gutter-sm">
                  <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
                    Oggi ({todayActiveTasks.length})
                  </h2>
                  {todayActiveTasks.length === 0 ? (
                    <EmptySectionState
                      title="Nessuna attività attiva per oggi"
                      actionLabel="Aggiungi attività"
                      onAction={() => setDesktopModalOpen(true)}
                    />
                  ) : (
                    <div className="flex flex-col gap-gutter-xs">
                      {todayActiveTasks.map((t) => (
                        <DesktopTaskRow
                          key={t.id}
                          task={t}
                          list={listLookup(t.listId)}
                          selected={selectedTaskId === t.id}
                          now={now}
                          onSelect={() => setSelectedTaskId(t.id)}
                          onToggleComplete={() => handleToggleComplete(t.id)}
                        />
                      ))}
                    </div>
                  )}
                </section>

                {/* Section: Completate (Collassabile) */}
                <CompletedTasksSection
                  tasks={todayCompletedTasks}
                  collapsed={isViewCollapsed('desktop', 'oggi')}
                  onToggleCollapse={() => handleToggleCollapseView('desktop', 'oggi')}
                  variant="desktop"
                  listLookup={listLookup}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={setSelectedTaskId}
                  onToggleComplete={handleToggleComplete}
                  sectionId="desktop-oggi"
                />
              </>
            ) : destination.kind === 'smart' && destination.id === 'prossimi-7' ? (
              <div className="flex flex-col gap-gutter-xl">
                {overdueTasks.length > 0 && (
                  <section className="flex flex-col gap-gutter-sm">
                    <div className="flex items-center justify-between">
                      <h2 className="font-title text-label-md text-app-error uppercase tracking-wide tabular-nums">
                        Scadute ({overdueTasks.length})
                      </h2>
                      <button
                        type="button"
                        onClick={handleRescheduleOverdueToToday}
                        className="font-label text-label-md text-app-primary hover:underline cursor-pointer"
                      >
                        Riprogramma a oggi
                      </button>
                    </div>
                    <div className="flex flex-col gap-gutter-xs">
                      {overdueTasks.map((t) => (
                        <DesktopTaskRow
                          key={t.id}
                          task={t}
                          list={listLookup(t.listId)}
                          selected={selectedTaskId === t.id}
                          variant="overdue"
                          now={now}
                          onSelect={() => setSelectedTaskId(t.id)}
                          onToggleComplete={() => handleToggleComplete(t.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}
                {next7Days.map((dayIso) => {
                  const dayTasks = applyFilterAndSort(
                    tasks.filter((t) => !t.completed && t.dueDate === dayIso)
                  );
                  if (dayTasks.length === 0) return null;
                  return (
                    <section key={dayIso} className="flex flex-col gap-gutter-sm">
                      <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
                        {dayIso === todayIso
                          ? `Oggi · ${formatDayHeader(dayIso)}`
                          : dayIso === addDaysIso(todayIso, 1)
                          ? `Domani · ${formatDayHeader(dayIso)}`
                          : formatDayHeader(dayIso)}{' '}
                        ({dayTasks.length})
                      </h2>
                      <div className="flex flex-col gap-gutter-xs">
                        {dayTasks.map((t) => (
                          <DesktopTaskRow
                            key={t.id}
                            task={t}
                            list={listLookup(t.listId)}
                            selected={selectedTaskId === t.id}
                            now={now}
                            onSelect={() => setSelectedTaskId(t.id)}
                            onToggleComplete={() => handleToggleComplete(t.id)}
                          />
                        ))}
                      </div>
                    </section>
                  );
                })}
                <CompletedTasksSection
                  tasks={applyFilterAndSort(
                    tasks.filter(
                      (t) =>
                        t.completed &&
                        (isWithinNext7Days(t.dueDate, todayIso) ||
                          t.completedAt === todayIso)
                    )
                  )}
                  collapsed={isViewCollapsed('desktop', 'prossimi-7')}
                  onToggleCollapse={() =>
                    handleToggleCollapseView('desktop', 'prossimi-7')
                  }
                  variant="desktop"
                  listLookup={listLookup}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={setSelectedTaskId}
                  onToggleComplete={handleToggleComplete}
                  sectionId="desktop-prossimi-7"
                />
              </div>
            ) : destination.kind === 'smart' && destination.id === 'inbox' ? (
              <DesktopFilteredTaskView
                activeTasks={applyFilterAndSort(
                  tasks.filter((t) => !t.completed && t.listId === null)
                )}
                completedTasks={applyFilterAndSort(
                  tasks.filter((t) => t.completed && t.listId === null)
                )}
                listLookup={listLookup}
                selectedTaskId={selectedTaskId}
                now={now}
                onSelect={setSelectedTaskId}
                onToggleComplete={handleToggleComplete}
                onAddClick={() => setDesktopModalOpen(true)}
                emptyTitle="Posta in arrivo vuota"
                completedCollapsed={isViewCollapsed('desktop', 'inbox')}
                onToggleCompletedCollapse={() =>
                  handleToggleCollapseView('desktop', 'inbox')
                }
                sectionId="desktop-inbox"
              />
            ) : destination.kind === 'smart' && destination.id === 'ricorrenti' ? (
              <DesktopFilteredTaskView
                activeTasks={applyFilterAndSort(
                  tasks.filter((t) => !t.completed && t.recurrence.type !== 'none')
                )}
                completedTasks={applyFilterAndSort(
                  tasks.filter((t) => t.completed && t.recurrence.type !== 'none')
                )}
                listLookup={listLookup}
                selectedTaskId={selectedTaskId}
                now={now}
                onSelect={setSelectedTaskId}
                onToggleComplete={handleToggleComplete}
                onAddClick={() => setDesktopModalOpen(true)}
                emptyTitle="Nessuna attività ricorrente"
                completedCollapsed={isViewCollapsed('desktop', 'ricorrenti')}
                onToggleCompletedCollapse={() =>
                  handleToggleCollapseView('desktop', 'ricorrenti')
                }
                sectionId="desktop-ricorrenti"
              />
            ) : (
              <DesktopFilteredTaskView
                activeTasks={applyFilterAndSort(
                  tasks.filter(
                    (t) =>
                      !t.completed &&
                      destination.kind === 'list' &&
                      t.listId === destination.id
                  )
                )}
                completedTasks={applyFilterAndSort(
                  tasks.filter(
                    (t) =>
                      t.completed &&
                      destination.kind === 'list' &&
                      t.listId === destination.id
                  )
                )}
                listLookup={listLookup}
                selectedTaskId={selectedTaskId}
                now={now}
                onSelect={setSelectedTaskId}
                onToggleComplete={handleToggleComplete}
                onAddClick={() => setDesktopModalOpen(true)}
                emptyTitle="Nessuna attività in questa lista"
                completedCollapsed={isViewCollapsed('desktop', `list:${destination.id}`)}
                onToggleCompletedCollapse={() =>
                  handleToggleCollapseView('desktop', `list:${destination.id}`)
                }
                sectionId={`desktop-list-${destination.id}`}
              />
            )}
          </div>
        </main>

        {/* Right Inspector */}
        <DesktopInspector
          task={selectedTask}
          lists={lists}
          onUpdateTask={handleUpdateTask}
          onToggleComplete={handleToggleComplete}
          onDeleteTask={handleDeleteTask}
          onDeleteSeries={handleDeleteSeries}
          onDuplicateTask={handleDuplicateTask}
          onDownloadAttachment={handleDownloadAttachment}
          onAddAttachment={handleAddAttachment}
          onRemoveAttachment={handleRemoveAttachment}
          downloadingAttachmentIds={downloadingAttachmentIds}
          removingAttachmentIds={removingAttachmentIds}
          attachmentDownloadErrors={attachmentDownloadErrors}
        />
      </div>

      {/* =====================================================================
          MOBILE SHELL (< lg)
         ===================================================================== */}
      <div className="min-h-screen flex flex-col bg-app-surface max-w-md mx-auto lg:hidden">
        {/* Sticky Mobile Header */}
        <header className="sticky top-0 z-20 bg-app-surface-container-lowest border-b border-app-outline-variant px-page-margin py-gutter-md flex items-center justify-between gap-gutter-sm">
          <div className="flex items-center gap-gutter-md min-w-0">
            {mobileTab === 'liste' && mobileSelectedListId && (
              <button
                type="button"
                aria-label="Torna alle liste"
                onClick={() => setMobileSelectedListId(null)}
                className="inline-flex items-center justify-center w-9 h-9 -ml-2 rounded text-app-on-surface"
              >
                <Icon name="arrow_back" size={20} />
              </button>
            )}
            <h1 className="font-headline text-display-lg-mobile text-app-on-surface truncate">
              {mobileHeaderTitle}
            </h1>
            <span className="font-label text-label-md text-app-on-surface-variant tabular-nums whitespace-nowrap">
              {headerDateLabel}
            </span>
            {overdueCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-app-error text-app-on-error font-mono text-[11px] tabular-nums shrink-0">
                {overdueCount}
              </span>
            )}
          </div>

          <div className="flex items-center gap-gutter-xs relative">
            <PWAInstallButton
              pwa={pwa}
              variant="compact"
              onInstalledToast={showToast}
            />
            <button
              type="button"
              aria-label="Notifiche"
              onClick={() => setShowNotificationSettings(true)}
              className="relative inline-flex items-center justify-center w-10 h-10 rounded text-app-on-surface-variant hover:bg-app-surface-container"
            >
              <Icon name="notifications" size={20} />
              {overdueCount > 0 && (
                <span className="absolute top-2 right-2 w-2 h-2 rounded-full bg-app-error" />
              )}
            </button>
            <button
              type="button"
              aria-label="Cerca"
              onClick={() => setMobileSearchOpen((p) => !p)}
              className={`inline-flex items-center justify-center w-10 h-10 rounded ${
                mobileSearchOpen
                  ? 'bg-app-primary-container text-app-on-primary-container'
                  : 'text-app-on-surface-variant hover:bg-app-surface-container'
              }`}
            >
              <Icon name="search" size={20} />
            </button>
            <button
              type="button"
              aria-label="Altre opzioni"
              onClick={() => setShowMobileMoreMenu((p) => !p)}
              className="inline-flex items-center justify-center w-10 h-10 rounded text-app-on-surface-variant hover:bg-app-surface-container"
            >
              <Icon name="more_horiz" size={20} />
            </button>

            {showMobileMoreMenu && (
              <div className="absolute right-0 top-full mt-1 z-30 w-52 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col">
                {mobileTab === 'liste' &&
                  mobileSelectedListId &&
                  mobileSelectedListId !== 'inbox' && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMobileMoreMenu(false);
                        setRenamingListId(mobileSelectedListId);
                      }}
                      className="px-3 py-2.5 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 border-b border-app-outline-variant/60"
                    >
                      <Icon name="edit" size={16} />
                      <span>Rinomina lista</span>
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => {
                    setShowMobileMoreMenu(false);
                    setShowNotificationSettings(true);
                  }}
                  className="px-3 py-2.5 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2"
                >
                  <Icon name="notifications_active" size={16} />
                  <span>Notifiche e PWA</span>
                </button>
                <button
                  type="button"
                  onClick={handleToggleTheme}
                  className="px-3 py-2.5 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2"
                >
                  <Icon name={darkMode ? 'light_mode' : 'dark_mode'} size={16} />
                  <span>{darkMode ? 'Tema chiaro' : 'Tema scuro'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleResetDemo}
                  className="px-3 py-2.5 text-left text-body-md text-app-on-surface-variant hover:bg-app-surface-container flex items-center gap-2"
                >
                  <Icon name="restart_alt" size={16} />
                  <span>Ripristina demo</span>
                </button>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="px-3 py-2.5 text-left text-body-md text-app-error hover:bg-app-surface-container flex items-center gap-2 border-t border-app-outline-variant/60"
                >
                  <Icon name="logout" size={16} />
                  <span>Esci</span>
                </button>
              </div>
            )}
          </div>
        </header>
        {!isOnline && (
          <div className="px-page-margin py-1.5 bg-app-warning-container text-app-on-warning-container font-label text-label-md text-center">
            Modalità offline attiva — modifiche sincronizzate al ripristino della rete
          </div>
        )}

        {mobileSearchOpen && (
          <div className="px-page-margin py-gutter-sm bg-app-surface-container-lowest border-b border-app-outline-variant">
            <div className="relative flex items-center">
              <Icon
                name="search"
                size={16}
                className="text-app-outline absolute left-3 pointer-events-none"
              />
              <input
                type="search"
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cerca attività o allegati..."
                className="w-full pl-9 pr-3 py-2 rounded border border-app-outline-variant bg-app-surface-container-low text-body-md text-app-on-surface focus:border-app-primary focus:outline-none"
              />
            </div>
          </div>
        )}

        {/* Main Scrollable Mobile Content */}
        <main className="flex-1 px-page-margin py-gutter-lg flex flex-col gap-gutter-xl pb-24">
          {!syncReady ? (
            <div className="flex flex-col gap-gutter-sm">
              <div className="h-14 rounded-md bg-app-surface-container-low animate-pulse" />
              <div className="h-14 rounded-md bg-app-surface-container-low animate-pulse" />
              <div className="h-14 rounded-md bg-app-surface-container-low animate-pulse" />
            </div>
          ) : searchQuery.trim() ? (
            (() => {
              const matched = applyFilterAndSort(tasks);
              const matchedActive = matched.filter((t) => !t.completed);
              const matchedCompleted = matched.filter((t) => t.completed);
              return (
                <div className="flex flex-col gap-gutter-lg">
                  <section className="flex flex-col gap-gutter-sm">
                    <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
                      Risultati ({matchedActive.length})
                    </h2>
                    {matched.length === 0 ? (
                      <EmptySectionState
                        title="Nessun risultato trovato"
                        actionLabel="Pulisci ricerca"
                        onAction={() => setSearchQuery('')}
                      />
                    ) : matchedActive.length === 0 ? null : (
                      <div className="rounded-md bg-app-surface-container-lowest border border-app-outline-variant divide-y divide-app-outline-variant/60">
                        {matchedActive.map((t) => (
                          <MobileTaskRow
                            key={t.id}
                            task={t}
                            list={listLookup(t.listId)}
                            now={now}
                            onOpen={() => setMobileDetailTaskId(t.id)}
                            onToggleComplete={() => handleToggleComplete(t.id)}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                  <CompletedTasksSection
                    tasks={matchedCompleted}
                    collapsed={isViewCollapsed('mobile', 'search')}
                    onToggleCollapse={() =>
                      handleToggleCollapseView('mobile', 'search')
                    }
                    variant="mobile"
                    listLookup={listLookup}
                    onOpenMobileDetail={setMobileDetailTaskId}
                    onToggleComplete={handleToggleComplete}
                    sectionId="mobile-search"
                  />
                </div>
              );
            })()
          ) : mobileTab === 'oggi' ? (
            <>
              {/* Quick Summary Bar */}
              <div className="flex items-center justify-between px-gutter-md py-gutter-sm rounded-md bg-app-surface-container-low border border-app-outline-variant">
                <span className="font-label text-label-md text-app-on-surface-variant tabular-nums">
                  {todayCompletedCount} completate oggi • {todayRemainingCount}{' '}
                  rimanenti
                </span>
                <span className="font-mono text-mono-sm text-app-primary tabular-nums">
                  {todayProgressPct}%
                </span>
              </div>

              {/* Group: Scadute */}
              {overdueTasks.length > 0 && (
                <section className="flex flex-col gap-gutter-sm">
                  <div className="flex items-center justify-between">
                    <h2 className="font-title text-label-md text-app-error uppercase tracking-wide">
                      Scadute
                    </h2>
                    <button
                      type="button"
                      onClick={handleRescheduleOverdueToToday}
                      className="font-label text-label-md text-app-primary"
                    >
                      Riprogramma
                    </button>
                  </div>
                  <div className="rounded-md bg-app-surface-container-lowest border border-app-outline-variant divide-y divide-app-outline-variant/60">
                    {overdueTasks.map((t) => (
                      <MobileTaskRow
                        key={t.id}
                        task={t}
                        list={listLookup(t.listId)}
                        now={now}
                        onOpen={() => setMobileDetailTaskId(t.id)}
                        onToggleComplete={() => handleToggleComplete(t.id)}
                      />
                    ))}
                  </div>
                </section>
              )}

              {/* Group: Oggi */}
              <section className="flex flex-col gap-gutter-sm">
                <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide">
                  Oggi
                </h2>
                {todayActiveTasks.length === 0 ? (
                  <EmptySectionState
                    title="Tutto completato per oggi"
                    actionLabel="Nuova attività"
                    onAction={() => setMobileSheetOpen(true)}
                  />
                ) : (
                  <div className="rounded-md bg-app-surface-container-lowest border border-app-outline-variant divide-y divide-app-outline-variant/60">
                    {todayActiveTasks.map((t, index) => (
                      <MobileTaskRow
                        key={t.id}
                        task={t}
                        list={listLookup(t.listId)}
                        isFirstHighlight={index === 0}
                        now={now}
                        onOpen={() => setMobileDetailTaskId(t.id)}
                        onToggleComplete={() => handleToggleComplete(t.id)}
                      />
                    ))}
                  </div>
                )}
              </section>

              {/* Group: Completate (Collassabile) */}
              <CompletedTasksSection
                tasks={todayCompletedTasks}
                collapsed={isViewCollapsed('mobile', 'oggi')}
                onToggleCollapse={() => handleToggleCollapseView('mobile', 'oggi')}
                variant="mobile"
                listLookup={listLookup}
                onOpenMobileDetail={setMobileDetailTaskId}
                onToggleComplete={handleToggleComplete}
                sectionId="mobile-oggi"
              />
            </>
          ) : mobileTab === 'calendario' ? (
            <div className="flex flex-col gap-gutter-lg">
              {/* 7-day strip */}
              <div className="grid grid-cols-7 gap-1.5">
                {next7Days.map((iso) => {
                  const active = mobileCalendarDay === iso;
                  const labelParts = formatDayHeader(iso).split(' ');
                  return (
                    <button
                      key={iso}
                      type="button"
                      onClick={() => setMobileCalendarDay(iso)}
                      className={`py-2 rounded-md flex flex-col items-center gap-0.5 transition-colors ${
                        active
                          ? 'bg-app-primary text-app-on-primary'
                          : 'bg-app-surface-container-lowest border border-app-outline-variant text-app-on-surface'
                      }`}
                    >
                      <span className="font-label text-[11px] opacity-80">
                        {labelParts[0]}
                      </span>
                      <span className="font-title text-title-md tabular-nums">
                        {labelParts[1]}
                      </span>
                    </button>
                  );
                })}
              </div>

              {(() => {
                const dayActive = applyFilterAndSort(
                  tasks.filter(
                    (t) => !t.completed && t.dueDate === mobileCalendarDay
                  )
                );
                const dayCompleted = applyFilterAndSort(
                  tasks.filter(
                    (t) => t.completed && t.dueDate === mobileCalendarDay
                  )
                );
                return (
                  <>
                    <section className="flex flex-col gap-gutter-sm">
                      <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
                        {formatDayHeader(mobileCalendarDay)} ({dayActive.length})
                      </h2>
                      {dayActive.length === 0 ? (
                        <EmptySectionState
                          title="Nessuna attività pianificata"
                          actionLabel="Aggiungi per questo giorno"
                          onAction={() => setMobileSheetOpen(true)}
                        />
                      ) : (
                        <div className="rounded-md bg-app-surface-container-lowest border border-app-outline-variant divide-y divide-app-outline-variant/60">
                          {dayActive.map((t) => (
                            <MobileTaskRow
                              key={t.id}
                              task={t}
                              list={listLookup(t.listId)}
                              now={now}
                              onOpen={() => setMobileDetailTaskId(t.id)}
                              onToggleComplete={() => handleToggleComplete(t.id)}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                    <CompletedTasksSection
                      tasks={dayCompleted}
                      collapsed={isViewCollapsed('mobile', 'calendario')}
                      onToggleCollapse={() =>
                        handleToggleCollapseView('mobile', 'calendario')
                      }
                      variant="mobile"
                      listLookup={listLookup}
                      onOpenMobileDetail={setMobileDetailTaskId}
                      onToggleComplete={handleToggleComplete}
                      sectionId="mobile-calendario"
                    />
                  </>
                );
              })()}
            </div>
          ) : mobileTab === 'liste' ? (
            mobileSelectedListId ? (
              (() => {
                const listActive = applyFilterAndSort(
                  tasks.filter(
                    (t) =>
                      !t.completed &&
                      (mobileSelectedListId === 'inbox'
                        ? t.listId === null
                        : t.listId === mobileSelectedListId)
                  )
                );
                const listCompleted = applyFilterAndSort(
                  tasks.filter(
                    (t) =>
                      t.completed &&
                      (mobileSelectedListId === 'inbox'
                        ? t.listId === null
                        : t.listId === mobileSelectedListId)
                  )
                );
                return (
                  <div className="flex flex-col gap-gutter-lg">
                    <section className="flex flex-col gap-gutter-sm">
                      {listActive.length === 0 ? (
                        <EmptySectionState
                          title="Nessuna attività in questa lista"
                          actionLabel="Aggiungi attività"
                          onAction={() => setMobileSheetOpen(true)}
                        />
                      ) : (
                        <div className="rounded-md bg-app-surface-container-lowest border border-app-outline-variant divide-y divide-app-outline-variant/60">
                          {listActive.map((t) => (
                            <MobileTaskRow
                              key={t.id}
                              task={t}
                              list={listLookup(t.listId)}
                              now={now}
                              onOpen={() => setMobileDetailTaskId(t.id)}
                              onToggleComplete={() => handleToggleComplete(t.id)}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                    <CompletedTasksSection
                      tasks={listCompleted}
                      collapsed={isViewCollapsed(
                        'mobile',
                        `liste:${mobileSelectedListId}`
                      )}
                      onToggleCollapse={() =>
                        handleToggleCollapseView(
                          'mobile',
                          `liste:${mobileSelectedListId}`
                        )
                      }
                      variant="mobile"
                      listLookup={listLookup}
                      onOpenMobileDetail={setMobileDetailTaskId}
                      onToggleComplete={handleToggleComplete}
                      sectionId={`mobile-liste-${mobileSelectedListId}`}
                    />
                  </div>
                );
              })()
            ) : (
              <div className="flex flex-col gap-gutter-sm">
                <button
                  type="button"
                  onClick={() => setMobileSelectedListId('inbox')}
                  className="p-gutter-lg rounded-md bg-app-surface-container-lowest border border-app-outline-variant flex items-center justify-between text-left"
                >
                  <span className="flex items-center gap-gutter-md">
                    <Icon name="inbox" size={20} className="text-app-primary" />
                    <span className="font-title text-title-md text-app-on-surface">
                      Posta in arrivo
                    </span>
                  </span>
                  <span className="font-mono text-mono-sm text-app-on-surface-variant tabular-nums">
                    {counts.inbox}
                  </span>
                </button>
                {lists.map((lst) => {
                  const menuKey = `mobile:${lst.id}`;
                  const menuOpen = openListMenuKey === menuKey;
                  return (
                    <div
                      key={lst.id}
                      data-list-context-menu
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setOpenListMenuKey(menuOpen ? null : menuKey);
                      }}
                      className="relative rounded-md bg-app-surface-container-lowest border border-app-outline-variant flex items-center justify-between"
                    >
                      <button
                        type="button"
                        onClick={() => setMobileSelectedListId(lst.id)}
                        className="flex-1 min-w-0 p-gutter-lg flex items-center justify-between text-left"
                      >
                        <span className="flex items-center gap-gutter-md min-w-0">
                          <span
                            className={`w-3 h-3 rounded-full shrink-0 ${
                              getListColorClasses(lst.color).dot
                            }`}
                          />
                          <span className="font-title text-title-md text-app-on-surface truncate">
                            {lst.name}
                          </span>
                        </span>
                        <span className="font-mono text-mono-sm text-app-on-surface-variant tabular-nums ml-2 shrink-0">
                          {counts.byList[lst.id] ?? 0}
                        </span>
                      </button>

                      <button
                        type="button"
                        aria-label={`Menu opzioni per ${lst.name}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenListMenuKey(menuOpen ? null : menuKey);
                        }}
                        className="mr-2 w-9 h-9 rounded inline-flex items-center justify-center text-app-on-surface-variant hover:bg-app-surface-container shrink-0"
                      >
                        <Icon name="more_vert" size={18} />
                      </button>

                      {menuOpen && (
                        <div
                          role="menu"
                          className="absolute right-2 top-full mt-1 z-30 w-44 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenListMenuKey(null);
                              setRenamingListId(lst.id);
                            }}
                            className="px-3 py-2.5 text-left font-body text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2"
                          >
                            <Icon name="edit" size={16} />
                            <span>Rinomina lista</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            (() => {
              const recurringActive = applyFilterAndSort(
                tasks.filter((t) => !t.completed && t.recurrence.type !== 'none')
              );
              const recurringCompleted = applyFilterAndSort(
                tasks.filter((t) => t.completed && t.recurrence.type !== 'none')
              );
              return (
                <div className="flex flex-col gap-gutter-lg">
                  <section className="flex flex-col gap-gutter-sm">
                    <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
                      Attività ricorrenti ({recurringActive.length})
                    </h2>
                    {recurringActive.length === 0 ? (
                      <EmptySectionState
                        title="Nessuna attività ricorrente attiva"
                        actionLabel="Nuova attività"
                        onAction={() => setMobileSheetOpen(true)}
                      />
                    ) : (
                      <div className="rounded-md bg-app-surface-container-lowest border border-app-outline-variant divide-y divide-app-outline-variant/60">
                        {recurringActive.map((t) => (
                          <MobileTaskRow
                            key={t.id}
                            task={t}
                            list={listLookup(t.listId)}
                            now={now}
                            onOpen={() => setMobileDetailTaskId(t.id)}
                            onToggleComplete={() => handleToggleComplete(t.id)}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                  <CompletedTasksSection
                    tasks={recurringCompleted}
                    collapsed={isViewCollapsed('mobile', 'ricorrenti')}
                    onToggleCollapse={() =>
                      handleToggleCollapseView('mobile', 'ricorrenti')
                    }
                    variant="mobile"
                    listLookup={listLookup}
                    onOpenMobileDetail={setMobileDetailTaskId}
                    onToggleComplete={handleToggleComplete}
                    sectionId="mobile-ricorrenti"
                  />
                </div>
              );
            })()
          )}
        </main>

        {/* Floating Quick-Add Button */}
        <div className="fixed bottom-20 right-4 z-20 lg:hidden">
          <button
            type="button"
            aria-label="Nuova attività"
            onClick={() => setMobileSheetOpen(true)}
            className="w-14 h-14 rounded-full bg-app-primary text-app-on-primary shadow-[0_8px_20px_rgba(79,93,140,0.35)] flex items-center justify-center hover:opacity-95 transition-colors cursor-pointer"
          >
            <Icon name="add" size={26} />
          </button>
        </div>

        {/* Sticky Bottom Navigation Bar */}
        <nav
          aria-label="Navigazione app"
          className="sticky bottom-0 z-10 bg-app-surface-container-lowest border-t border-app-outline-variant px-gutter-lg py-gutter-sm grid grid-cols-4 items-center"
        >
          {(
            [
              { id: 'oggi', label: 'Oggi', icon: 'today' },
              { id: 'calendario', label: 'Calendario', icon: 'calendar_month' },
              { id: 'liste', label: 'Liste', icon: 'folder' },
              { id: 'ricorrenti', label: 'Ricorrenti', icon: 'repeat' },
            ] as const
          ).map((tab) => {
            const active = mobileTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setMobileTab(tab.id);
                  if (tab.id !== 'liste') setMobileSelectedListId(null);
                }}
                className={`flex flex-col items-center gap-0.5 py-0.5 ${
                  active ? 'text-app-primary' : 'text-app-on-surface-variant'
                }`}
              >
                <Icon name={tab.icon} size={22} filled={active} />
                <span className="font-label text-label-md">{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* =====================================================================
          SHARED MODALS & TOAST
         ===================================================================== */}
      <QuickAddDesktopModal
        open={desktopModalOpen}
        lists={lists}
        defaultListId={destination.kind === 'list' ? destination.id : 'personale'}
        defaultDueDate={
          destination.kind === 'smart' && destination.id === 'inbox'
            ? null
            : todayIso
        }
        defaultReminder={defaultTaskReminderLabel}
        onClose={() => setDesktopModalOpen(false)}
        onCreateTask={handleCreateTask}
      />

      <QuickAddMobileSheet
        open={mobileSheetOpen}
        lists={lists}
        defaultListId={
          mobileTab === 'liste' && mobileSelectedListId && mobileSelectedListId !== 'inbox'
            ? mobileSelectedListId
            : 'lavoro'
        }
        defaultDueDate={
          mobileTab === 'calendario' ? mobileCalendarDay : todayIso
        }
        defaultReminder={defaultTaskReminderLabel}
        onClose={() => setMobileSheetOpen(false)}
        onCreateTask={handleCreateTask}
      />

      <NotificationSettingsModal
        open={showNotificationSettings}
        onClose={() => setShowNotificationSettings(false)}
        settings={notificationSettings}
        onUpdateSettings={handleUpdateNotificationSettings}
        permission={notificationPermission}
        messagingSupport={messagingSupport}
        requestingPermission={requestingNotificationPerm}
        onRequestEnableNotifications={handleRequestEnableNotifications}
        devices={registeredDevices}
        currentDeviceId={currentDeviceId}
        onRemoveDevice={handleRemoveRegisteredDevice}
        overdueCount={overdueCount}
        badgingSupported={badgingSupported}
        pwa={pwa}
        lastPushSyncMessage={lastPushSyncMessage}
        onShowToast={showToast}
      />

      <RenameListModal
        open={renamingListId !== null}
        list={lists.find((l) => l.id === renamingListId) ?? null}
        existingLists={lists}
        onClose={() => setRenamingListId(null)}
        onSave={handleRenameList}
      />

      {foregroundPushNotice && (
        <div
          role="alert"
          className="fixed top-4 right-4 z-50 max-w-sm p-gutter-md rounded-md bg-app-surface-container-lowest border border-app-primary/40 shadow-lg flex items-start gap-gutter-md"
        >
          <Icon name="notifications_active" size={20} className="text-app-primary mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="font-title text-label-lg text-app-on-surface truncate">
              {foregroundPushNotice.title}
            </p>
            <p className="font-body text-label-md text-app-on-surface-variant">
              {foregroundPushNotice.body}
            </p>
            <div className="mt-2 flex items-center gap-2">
              {foregroundPushNotice.taskId && (
                <button
                  type="button"
                  onClick={() => {
                    const tid = foregroundPushNotice.taskId!;
                    setForegroundPushNotice(null);
                    openTaskFromDeepLink(tid);
                  }}
                  className="px-2.5 py-1 rounded bg-app-primary text-app-on-primary font-label text-label-md cursor-pointer"
                >
                  Apri attività
                </button>
              )}
              <button
                type="button"
                onClick={() => setForegroundPushNotice(null)}
                className="px-2 py-1 rounded text-label-md text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer"
              >
                Chiudi
              </button>
            </div>
          </div>
        </div>
      )}

      {toastMessage && (
        <div
          role="status"
          className="fixed bottom-24 lg:bottom-6 left-1/2 -translate-x-1/2 z-50 max-w-[calc(100vw-2rem)] px-4 py-2.5 rounded-md bg-app-inverse-surface text-app-inverse-on-surface font-label text-label-lg shadow-lg text-center"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}

interface EmptySectionStateProps {
  title: string;
  actionLabel: string;
  onAction: () => void;
}

const EmptySectionState: React.FC<EmptySectionStateProps> = ({
  title,
  actionLabel,
  onAction,
}) => (
  <div className="p-gutter-xl rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col items-center justify-center text-center gap-gutter-sm">
    <p className="font-body text-body-md text-app-on-surface-variant">{title}</p>
    <button
      type="button"
      onClick={onAction}
      className="px-gutter-md py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-md hover:opacity-90 cursor-pointer"
    >
      {actionLabel}
    </button>
  </div>
);

interface DesktopFilteredTaskViewProps {
  activeTasks: Task[];
  completedTasks: Task[];
  listLookup: (id: string | null) => TaskList | null;
  selectedTaskId: string | null;
  now: Date;
  onSelect: (id: string) => void;
  onToggleComplete: (id: string) => void;
  onAddClick: () => void;
  emptyTitle: string;
  completedCollapsed: boolean;
  onToggleCompletedCollapse: () => void;
  sectionId: string;
}

const DesktopFilteredTaskView: React.FC<DesktopFilteredTaskViewProps> = ({
  activeTasks,
  completedTasks,
  listLookup,
  selectedTaskId,
  now,
  onSelect,
  onToggleComplete,
  onAddClick,
  emptyTitle,
  completedCollapsed,
  onToggleCompletedCollapse,
  sectionId,
}) => (
  <>
    <section className="flex flex-col gap-gutter-sm">
      <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
        Da fare ({activeTasks.length})
      </h2>
      {activeTasks.length === 0 ? (
        <EmptySectionState
          title={emptyTitle}
          actionLabel="Nuova attività"
          onAction={onAddClick}
        />
      ) : (
        <div className="flex flex-col gap-gutter-xs">
          {activeTasks.map((t) => (
            <DesktopTaskRow
              key={t.id}
              task={t}
              list={listLookup(t.listId)}
              selected={selectedTaskId === t.id}
              now={now}
              onSelect={() => onSelect(t.id)}
              onToggleComplete={() => onToggleComplete(t.id)}
            />
          ))}
        </div>
      )}
    </section>

    <CompletedTasksSection
      tasks={completedTasks}
      collapsed={completedCollapsed}
      onToggleCollapse={onToggleCompletedCollapse}
      variant="desktop"
      listLookup={listLookup}
      selectedTaskId={selectedTaskId}
      onSelectTask={onSelect}
      onToggleComplete={onToggleComplete}
      sectionId={sectionId}
    />
  </>
);

interface DesktopSearchResultsProps {
  tasks: Task[];
  listLookup: (id: string | null) => TaskList | null;
  selectedTaskId: string | null;
  now: Date;
  onSelect: (id: string) => void;
  onToggleComplete: (id: string) => void;
  completedCollapsed: boolean;
  onToggleCompletedCollapse: () => void;
}

const DesktopSearchResults: React.FC<DesktopSearchResultsProps> = ({
  tasks,
  listLookup,
  selectedTaskId,
  now,
  onSelect,
  onToggleComplete,
  completedCollapsed,
  onToggleCompletedCollapse,
}) => {
  const activeResults = tasks.filter((t) => !t.completed);
  const completedResults = tasks.filter((t) => t.completed);

  return (
    <div className="flex flex-col gap-gutter-xl">
      <section className="flex flex-col gap-gutter-sm">
        <h2 className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
          Risultati ({activeResults.length})
        </h2>
        {tasks.length === 0 ? (
          <div className="p-gutter-xl rounded-md bg-app-surface-container-low border border-app-outline-variant text-center">
            <p className="font-body text-body-md text-app-on-surface-variant">
              Nessuna attività o allegato corrisponde alla ricerca.
            </p>
          </div>
        ) : activeResults.length === 0 ? null : (
          <div className="flex flex-col gap-gutter-xs">
            {activeResults.map((t) => (
              <DesktopTaskRow
                key={t.id}
                task={t}
                list={listLookup(t.listId)}
                selected={selectedTaskId === t.id}
                now={now}
                onSelect={() => onSelect(t.id)}
                onToggleComplete={() => onToggleComplete(t.id)}
              />
            ))}
          </div>
        )}
      </section>

      <CompletedTasksSection
        tasks={completedResults}
        collapsed={completedCollapsed}
        onToggleCollapse={onToggleCompletedCollapse}
        variant="desktop"
        listLookup={listLookup}
        selectedTaskId={selectedTaskId}
        onSelectTask={onSelect}
        onToggleComplete={onToggleComplete}
        sectionId="desktop-search"
      />
    </div>
  );
};
