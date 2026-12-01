import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  where,
} from 'firebase/firestore';
import {
  deleteToken,
  getMessaging,
  getToken,
  isSupported as isFcmSupported,
  MessagePayload,
  Messaging,
  onMessage,
} from 'firebase/messaging';
import { app, db, handleFirestoreError, OperationType } from '../firebase';
import { DevicePlatform, RegisteredDevice } from '../types';
import { getServiceWorkerRegistration } from './pwaService';

const DEVICE_ID_STORAGE_KEY = 'tasklist:device-id:v1';

let cachedMessaging: Messaging | null = null;

export function getVapidPublicKey(): string {
  const key = import.meta.env.VITE_FIREBASE_VAPID_KEY;
  return typeof key === 'string' ? key.trim() : '';
}

export function isVapidConfigured(): boolean {
  return getVapidPublicKey().length > 10;
}

export function getOrCreateStableDeviceId(): string {
  if (typeof window === 'undefined') return 'device-server';
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
      return existing;
    }
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, '')
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const nextId = `dev-${rand}`.slice(0, 64);
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, nextId);
    return nextId;
  } catch {
    return `dev-${Date.now()}`.slice(0, 64);
  }
}

export function detectDeviceMetadata(): {
  platform: DevicePlatform;
  browser: string;
  deviceLabel: string;
  standalone: boolean;
  timezone: string;
} {
  if (typeof navigator === 'undefined') {
    return {
      platform: 'other',
      browser: 'Unknown',
      deviceLabel: 'Dispositivo',
      standalone: false,
      timezone: 'Europe/Rome',
    };
  }
  const ua = navigator.userAgent;
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  const isAndroid = /Android/i.test(ua);
  const platform: DevicePlatform = isIos
    ? 'ios'
    : isAndroid
    ? 'android'
    : /Windows|Macintosh|Linux|CrOS/i.test(ua)
    ? 'desktop'
    : 'other';

  const browser = /Edg/i.test(ua)
    ? 'Edge'
    : /Chrome|CriOS/i.test(ua)
    ? 'Chrome'
    : /Firefox|FxiOS/i.test(ua)
    ? 'Firefox'
    : /Safari/i.test(ua)
    ? 'Safari'
    : 'Browser';

  const platformName =
    platform === 'ios'
      ? 'iPhone / iPad'
      : platform === 'android'
      ? 'Android'
      : /Windows/i.test(ua)
      ? 'Windows'
      : /Macintosh/i.test(ua)
      ? 'Mac'
      : 'Desktop';

  const standalone =
    typeof window !== 'undefined' &&
    ((typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches) ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone));

  const timezone = (
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Rome'
  ).slice(0, 80);

  return {
    platform,
    browser: browser.slice(0, 40),
    deviceLabel: `${browser} su ${platformName}${standalone ? ' (PWA)' : ''}`.slice(0, 120),
    standalone,
    timezone,
  };
}

export function getBrowserNotificationPermission():
  | NotificationPermission
  | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export async function checkMessagingEnvironmentSupport(): Promise<{
  supported: boolean;
  reason?: string;
}> {
  if (typeof window === 'undefined') {
    return { supported: false, reason: 'Ambiente non browser.' };
  }
  if (!('Notification' in window)) {
    return {
      supported: false,
      reason: 'Questo browser non supporta le notifiche Web.',
    };
  }
  if (!('serviceWorker' in navigator)) {
    return {
      supported: false,
      reason: 'Service Worker non supportato in questo browser.',
    };
  }
  try {
    const fcmOk = await isFcmSupported();
    if (!fcmOk) {
      const meta = detectDeviceMetadata();
      if (meta.platform === 'ios' && !meta.standalone) {
        return {
          supported: false,
          reason:
            'Su iOS/iPadOS installa prima Tasklist nella schermata Home per abilitare le notifiche push.',
        };
      }
      return {
        supported: false,
        reason: 'Firebase Cloud Messaging non supportato in questo contesto.',
      };
    }
    return { supported: true };
  } catch {
    return {
      supported: false,
      reason: 'Impossibile verificare il supporto Web Push.',
    };
  }
}

async function getMessagingInstance(): Promise<Messaging | null> {
  if (cachedMessaging) return cachedMessaging;
  const check = await checkMessagingEnvironmentSupport();
  if (!check.supported) return null;
  cachedMessaging = getMessaging(app);
  return cachedMessaging;
}

export interface SyncDevicePushResult {
  status:
    | 'registered'
    | 'missing_vapid'
    | 'permission_not_granted'
    | 'unsupported'
    | 'disabled'
    | 'error';
  token?: string;
  deviceId: string;
  message?: string;
}

export async function syncDevicePushRegistration(
  uid: string,
  notificationsEnabled: boolean
): Promise<SyncDevicePushResult> {
  const deviceId = getOrCreateStableDeviceId();
  const permission = getBrowserNotificationPermission();
  const meta = detectDeviceMetadata();
  const deviceRef = doc(db, 'users', uid, 'devices', deviceId);

  if (!notificationsEnabled) {
    try {
      await setDoc(
        deviceRef,
        {
          uid,
          deviceId,
          token: '',
          platform: meta.platform,
          browser: meta.browser,
          deviceLabel: meta.deviceLabel,
          standalone: meta.standalone,
          permission,
          notificationsEnabled: false,
          timezone: meta.timezone,
          updatedAt: serverTimestamp(),
          lastSeenAt: serverTimestamp(),
        },
        { merge: true }
      );
    } catch {
      // Non-blocking when offline
    }
    return { status: 'disabled', deviceId };
  }

  if (permission !== 'granted') {
    return {
      status: permission === 'unsupported' ? 'unsupported' : 'permission_not_granted',
      deviceId,
    };
  }

  const vapidKey = getVapidPublicKey();
  if (!vapidKey) {
    return {
      status: 'missing_vapid',
      deviceId,
      message:
        'Configura VITE_FIREBASE_VAPID_KEY per ottenere il token FCM su questo dispositivo.',
    };
  }

  const messaging = await getMessagingInstance();
  if (!messaging) {
    return {
      status: 'unsupported',
      deviceId,
      message: 'Web Push / FCM non supportato in questo browser.',
    };
  }

  try {
    const registration =
      getServiceWorkerRegistration() ??
      (await navigator.serviceWorker.ready.catch(() => null));
    const token = await getToken(messaging, {
      vapidKey,
      ...(registration ? { serviceWorkerRegistration: registration } : {}),
    });

    if (!token) {
      return {
        status: 'error',
        deviceId,
        message: 'Impossibile ottenere un token FCM valido dal browser.',
      };
    }

    await setDoc(deviceRef, {
      uid,
      deviceId,
      token,
      platform: meta.platform,
      browser: meta.browser,
      deviceLabel: meta.deviceLabel,
      standalone: meta.standalone,
      permission: 'granted',
      notificationsEnabled: true,
      timezone: meta.timezone,
      updatedAt: serverTimestamp(),
      lastSeenAt: serverTimestamp(),
    });

    return { status: 'registered', token, deviceId };
  } catch (err) {
    return {
      status: 'error',
      deviceId,
      message:
        err instanceof Error
          ? err.message
          : 'Errore durante la registrazione del token FCM.',
    };
  }
}

export async function removeRegisteredDevice(
  uid: string,
  deviceId: string
): Promise<void> {
  const path = `users/${uid}/devices/${deviceId}`;
  try {
    if (deviceId === getOrCreateStableDeviceId()) {
      const messaging = await getMessagingInstance();
      if (messaging) {
        await deleteToken(messaging).catch(() => undefined);
      }
    }
    await deleteDoc(doc(db, 'users', uid, 'devices', deviceId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function cleanupDeviceRegistrationOnSignOut(
  uid: string
): Promise<void> {
  const deviceId = getOrCreateStableDeviceId();
  try {
    const messaging = await getMessagingInstance();
    if (messaging) {
      await deleteToken(messaging).catch(() => undefined);
    }
  } catch {
    // Ignore FCM deleteToken failures during offline signout
  }
  try {
    await deleteDoc(doc(db, 'users', uid, 'devices', deviceId));
  } catch {
    // Non-blocking cleanup
  }
}

export function subscribeRegisteredDevices(
  uid: string,
  onData: (devices: RegisteredDevice[]) => void
): () => void {
  const path = `users/${uid}/devices`;
  const q = query(
    collection(db, 'users', uid, 'devices'),
    where('uid', '==', uid)
  );
  return onSnapshot(
    q,
    (snap) => {
      const devices: RegisteredDevice[] = snap.docs
        .map((d) => {
          const data = d.data();
          const updatedTs = data.updatedAt ?? data.lastSeenAt;
          const lastSeenTs = data.lastSeenAt ?? data.updatedAt;
          return {
            id: d.id,
            uid: String(data.uid ?? uid),
            token: String(data.token ?? ''),
            platform: (data.platform ?? 'other') as DevicePlatform,
            browser: String(data.browser ?? 'Browser'),
            deviceLabel: String(data.deviceLabel ?? 'Dispositivo'),
            standalone: Boolean(data.standalone),
            permission: (data.permission ?? 'default') as
              | NotificationPermission
              | 'unsupported',
            notificationsEnabled: Boolean(data.notificationsEnabled),
            timezone: String(data.timezone ?? 'Europe/Rome'),
            updatedAt:
              updatedTs instanceof Timestamp
                ? updatedTs.toDate().toISOString()
                : undefined,
            lastSeenAt:
              lastSeenTs instanceof Timestamp
                ? lastSeenTs.toDate().toISOString()
                : undefined,
          };
        })
        .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
      onData(devices);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function subscribeForegroundPushMessages(
  handler: (payload: {
    title: string;
    body: string;
    taskId?: string;
  }) => void
): Promise<() => void> {
  const messaging = await getMessagingInstance();
  if (!messaging) return () => undefined;

  return onMessage(messaging, (payload: MessagePayload) => {
    const title =
      payload.data?.title ||
      payload.notification?.title ||
      'Tasklist – Promemoria attività';
    const body =
      payload.data?.body ||
      payload.notification?.body ||
      'Controlla le attività in scadenza.';
    const taskId = payload.data?.taskId;
    handler({ title, body, taskId });
  });
}
