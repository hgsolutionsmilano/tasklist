import { registerSW } from 'virtual:pwa-register';
import { attachmentUploadManager, isActiveUploadPhase } from './attachmentUploadManager';

let activeRegistration: ServiceWorkerRegistration | null = null;
let updateTriggerFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
let initialized = false;
const registrationListeners = new Set<(reg: ServiceWorkerRegistration | null) => void>();
const updateListeners = new Set<(available: boolean) => void>();

export function getServiceWorkerRegistration(): ServiceWorkerRegistration | null {
  return activeRegistration;
}

export function subscribeServiceWorkerRegistration(
  listener: (reg: ServiceWorkerRegistration | null) => void
): () => void {
  registrationListeners.add(listener);
  listener(activeRegistration);
  return () => {
    registrationListeners.delete(listener);
  };
}

export function subscribePWAUpdateAvailable(
  listener: (available: boolean) => void
): () => void {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}

export async function applyPendingPWAUpdate(): Promise<void> {
  if (!updateTriggerFn) return;
  await updateTriggerFn(true);
}

function hasActiveUploads(): boolean {
  return attachmentUploadManager
    .getJobs()
    .some((job) => isActiveUploadPhase(job.phase));
}

export function initPWAServiceWorker(): void {
  if (initialized || typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  initialized = true;

  updateTriggerFn = registerSW({
    immediate: true,
    onRegisteredSW(_swUrl, registration) {
      if (registration) {
        activeRegistration = registration;
        for (const l of registrationListeners) l(registration);
        // Periodically check for updates while standalone/open
        window.setInterval(() => {
          if (navigator.onLine) {
            void registration.update().catch(() => undefined);
          }
        }, 60 * 60 * 1000);
      }
    },
    onNeedRefresh() {
      // Do not reload automatically if user has uploads in flight
      if (hasActiveUploads()) {
        for (const l of updateListeners) l(true);
        return;
      }
      for (const l of updateListeners) l(true);
      // Safely activate waiting SW when idle
      if (updateTriggerFn) {
        void updateTriggerFn(true);
      }
    },
    onRegisterError(err) {
      console.warn('[PWA] Service Worker registration error:', err);
    },
  });

  // Also grab existing ready registration if available
  void navigator.serviceWorker.ready
    .then((reg) => {
      if (!activeRegistration) {
        activeRegistration = reg;
        for (const l of registrationListeners) l(reg);
      }
    })
    .catch(() => undefined);
}
