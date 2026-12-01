import React from 'react';
import { PWAInstallState } from '../hooks/usePWAInstall';
import { isVapidConfigured } from '../services/messagingService';
import {
  NotificationLeadTime,
  NotificationSettings,
  RegisteredDevice,
} from '../types';
import { LEAD_TIME_OPTIONS } from '../utils/overdueUtils';
import { Icon } from './Icon';
import { PWAInstallButton } from './PWAInstallButton';

interface NotificationSettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: NotificationSettings;
  onUpdateSettings: (next: NotificationSettings) => Promise<void>;
  permission: NotificationPermission | 'unsupported';
  messagingSupport: { supported: boolean; reason?: string };
  requestingPermission: boolean;
  onRequestEnableNotifications: () => Promise<void>;
  devices: RegisteredDevice[];
  currentDeviceId: string;
  onRemoveDevice: (deviceId: string) => Promise<void>;
  overdueCount: number;
  badgingSupported: boolean;
  pwa: PWAInstallState;
  lastPushSyncMessage: string | null;
  onShowToast?: (msg: string) => void;
}

export const NotificationSettingsModal: React.FC<NotificationSettingsModalProps> = ({
  open,
  onClose,
  settings,
  onUpdateSettings,
  permission,
  messagingSupport,
  requestingPermission,
  onRequestEnableNotifications,
  devices,
  currentDeviceId,
  onRemoveDevice,
  overdueCount,
  badgingSupported,
  pwa,
  lastPushSyncMessage,
  onShowToast,
}) => {
  const [removingDeviceIds, setRemovingDeviceIds] = React.useState<
    Record<string, boolean>
  >({});

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const vapidReady = isVapidConfigured();
  const currentDevice = devices.find((d) => d.id === currentDeviceId);

  const toggleSetting = async (
    key: 'enabled' | 'dueSoonEnabled' | 'overdueEnabled' | 'customRemindersEnabled'
  ) => {
    if (key === 'enabled' && !settings.enabled && permission === 'default') {
      await onRequestEnableNotifications();
      return;
    }
    await onUpdateSettings({
      ...settings,
      [key]: !settings[key],
    });
  };

  const handleLeadTimeChange = async (leadTime: NotificationLeadTime) => {
    await onUpdateSettings({
      ...settings,
      defaultLeadTime: leadTime,
    });
  };

  const handleDeleteDevice = async (deviceId: string) => {
    setRemovingDeviceIds((prev) => ({ ...prev, [deviceId]: true }));
    try {
      await onRemoveDevice(deviceId);
    } finally {
      setRemovingDeviceIds((prev) => {
        const next = { ...prev };
        delete next[deviceId];
        return next;
      });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-app-inverse-surface/35 flex items-center justify-center p-gutter-md sm:p-gutter-lg"
      onClick={onClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="notifications-settings-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-lg bg-app-surface-container-lowest border border-app-outline-variant shadow-[0_12px_32px_rgba(13,14,18,0.16)] flex flex-col max-h-[90vh] overflow-hidden"
      >
        <header className="px-gutter-xl py-gutter-lg border-b border-app-outline-variant flex items-center justify-between gap-gutter-md shrink-0">
          <div className="flex items-center gap-gutter-sm min-w-0">
            <Icon name="notifications_active" size={22} className="text-app-primary" />
            <div className="min-w-0">
              <h2
                id="notifications-settings-title"
                className="font-headline text-headline-md text-app-on-surface truncate"
              >
                Notifiche e App PWA
              </h2>
              <p className="font-label text-label-md text-app-on-surface-variant truncate">
                Avvisi scadenze, badge app e dispositivi collegati
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Chiudi impostazioni notifiche"
            onClick={onClose}
            className="inline-flex items-center justify-center w-9 h-9 rounded text-app-on-surface-variant hover:bg-app-surface-container transition-colors cursor-pointer"
          >
            <Icon name="close" size={20} />
          </button>
        </header>

        <div className="p-gutter-xl overflow-y-auto flex flex-col gap-gutter-xl">
          {/* Permission & Push Explanation Panel (Never auto-requested on load) */}
          <section className="p-gutter-lg rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col gap-gutter-md">
            <div className="flex items-start justify-between gap-gutter-md">
              <div className="flex items-start gap-gutter-md min-w-0">
                <div
                  className={`w-10 h-10 rounded flex items-center justify-center shrink-0 ${
                    permission === 'granted' && settings.enabled
                      ? 'bg-app-success-container text-app-on-success-container'
                      : permission === 'denied'
                      ? 'bg-app-error-container/25 text-app-error'
                      : 'bg-app-primary-container text-app-on-primary-container'
                  }`}
                >
                  <Icon
                    name={
                      permission === 'granted' && settings.enabled
                        ? 'notifications_active'
                        : permission === 'denied'
                        ? 'notifications_off'
                        : 'notifications'
                    }
                    size={20}
                  />
                </div>
                <div className="min-w-0">
                  <h3 className="font-title text-title-md text-app-on-surface">
                    {permission === 'granted'
                      ? settings.enabled
                        ? 'Notifiche abilitate'
                        : 'Permesso concesso (notifiche in pausa)'
                      : permission === 'denied'
                      ? 'Notifiche bloccate dal browser'
                      : permission === 'unsupported'
                      ? 'Notifiche push non supportate qui'
                      : 'Ricevi avvisi per attività in scadenza e scadute'}
                  </h3>
                  <p className="font-body text-body-md text-app-on-surface-variant mt-0.5">
                    {permission === 'granted'
                      ? currentDevice?.token
                        ? 'Questo dispositivo è registrato per ricevere notifiche push anche a browser ridotto.'
                        : lastPushSyncMessage ||
                          'Il browser consente le notifiche per Tasklist.'
                      : permission === 'denied'
                      ? 'Hai bloccato il permesso di notifica. Puoi riattivarlo dalle impostazioni del sito del browser (icona lucchetto/impostazioni nella barra indirizzi → Notifiche → Consenti), poi ricarica la pagina.'
                      : permission === 'unsupported'
                      ? messagingSupport.reason ||
                        'Questo browser o ambiente non supporta le Web Push Notifications.'
                      : 'Attivando le notifiche riceverai promemoria puntuali prima della scadenza e avvisi sulle attività scadute.'}
                  </p>
                </div>
              </div>
            </div>

            {permission === 'default' && messagingSupport.supported && (
              <div className="flex flex-wrap items-center justify-end gap-gutter-sm">
                <button
                  type="button"
                  disabled={requestingPermission}
                  onClick={() => void onRequestEnableNotifications()}
                  className="inline-flex items-center gap-gutter-xs px-gutter-lg py-gutter-sm rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 disabled:opacity-60 cursor-pointer"
                >
                  <Icon
                    name={requestingPermission ? 'sync' : 'notifications_active'}
                    size={18}
                    className={requestingPermission ? 'animate-spin' : undefined}
                  />
                  <span>
                    {requestingPermission
                      ? 'Attivazione...'
                      : 'Abilita notifiche'}
                  </span>
                </button>
              </div>
            )}

            {!vapidReady && (
              <div className="p-gutter-sm rounded border border-app-warning/40 bg-app-warning-container/25 font-body text-label-md text-app-on-surface">
                <strong>Configurazione push incompleta:</strong> imposta{' '}
                <code className="font-mono">VITE_FIREBASE_VAPID_KEY</code>{' '}
                nell’ambiente per generare il token FCM del dispositivo e
                distribuisci le Cloud Functions su piano Firebase Blaze per l’invio
                automatico in background.
              </div>
            )}
          </section>

          {/* Preferences Toggles */}
          <section className="flex flex-col gap-gutter-md">
            <h3 className="font-title text-title-md text-app-on-surface">
              Preferenze notifiche
            </h3>

            <div className="rounded-md border border-app-outline-variant divide-y divide-app-outline-variant/60 bg-app-surface-container-lowest">
              <PreferenceToggleRow
                label="Attiva notifiche Tasklist"
                description="Interruttore principale sincronizzato sul tuo profilo."
                checked={settings.enabled}
                onToggle={() => void toggleSetting('enabled')}
              />
              <PreferenceToggleRow
                label="Attività in scadenza"
                description="Avvisa prima dell’orario di scadenza secondo l’anticipo scelto."
                checked={settings.dueSoonEnabled}
                disabled={!settings.enabled}
                onToggle={() => void toggleSetting('dueSoonEnabled')}
              />
              <PreferenceToggleRow
                label="Attività scadute"
                description="Invia una notifica quando un’attività supera la data/ora limite."
                checked={settings.overdueEnabled}
                disabled={!settings.enabled}
                onToggle={() => void toggleSetting('overdueEnabled')}
              />
              <PreferenceToggleRow
                label="Promemoria personalizzati per attività"
                description="Rispetta l’anticipo specifico configurato su ogni singolo task."
                checked={settings.customRemindersEnabled}
                disabled={!settings.enabled}
                onToggle={() => void toggleSetting('customRemindersEnabled')}
              />
            </div>

            <div className="grid sm:grid-cols-2 gap-gutter-md">
              <label className="flex flex-col gap-1.5">
                <span className="font-label text-label-lg text-app-on-surface">
                  Anticipo predefinito
                </span>
                <select
                  value={settings.defaultLeadTime}
                  disabled={!settings.enabled}
                  onChange={(e) =>
                    void handleLeadTimeChange(
                      e.target.value as NotificationLeadTime
                    )
                  }
                  className="px-3 py-2 rounded border border-app-outline-variant bg-app-surface-container-low text-body-md text-app-on-surface focus:border-app-primary focus:outline-none disabled:opacity-60"
                >
                  {LEAD_TIME_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="flex flex-col gap-1.5">
                <span className="font-label text-label-lg text-app-on-surface">
                  Fuso orario rilevato
                </span>
                <div className="px-3 py-2 rounded border border-app-outline-variant bg-app-surface-container-low font-mono text-mono-sm text-app-on-surface-variant truncate">
                  {settings.timezone}
                </div>
              </div>
            </div>
          </section>

          {/* Badging & PWA Status */}
          <section className="flex flex-col gap-gutter-md">
            <h3 className="font-title text-title-md text-app-on-surface">
              Badge attività scadute e stato PWA
            </h3>

            <div className="p-gutter-md rounded-md bg-app-surface-container-low border border-app-outline-variant flex items-center justify-between gap-gutter-md">
              <div className="min-w-0">
                <p className="font-title text-label-lg text-app-on-surface">
                  Conteggio attuale attività scadute: {overdueCount}
                </p>
                <p className="font-body text-label-md text-app-on-surface-variant">
                  {badgingSupported
                    ? 'App Badging API supportata: il badge sull’icona viene aggiornato automaticamente con il numero reale di attività scadute.'
                    : 'Questo browser non supporta l’App Badging API sull’icona di sistema; il conteggio rimane visibile all’interno di Tasklist.'}
                </p>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full font-mono text-mono-sm tabular-nums shrink-0 ${
                  overdueCount > 0
                    ? 'bg-app-error text-app-on-error'
                    : 'bg-app-success-container text-app-on-success-container'
                }`}
              >
                {overdueCount}
              </span>
            </div>

            <PWAInstallButton
              pwa={pwa}
              variant="card"
              onInstalledToast={onShowToast}
            />
          </section>

          {/* Authorized Devices */}
          <section className="flex flex-col gap-gutter-sm">
            <div className="flex items-center justify-between">
              <h3 className="font-title text-title-md text-app-on-surface">
                Dispositivi autorizzati ({devices.length})
              </h3>
              <span className="font-label text-label-md text-app-on-surface-variant">
                Sincronizzati su Firestore
              </span>
            </div>

            {devices.length === 0 ? (
              <div className="p-gutter-md rounded-md border border-dashed border-app-outline-variant text-center font-body text-label-md text-app-on-surface-variant">
                Nessun dispositivo registrato per le notifiche push.
              </div>
            ) : (
              <div className="rounded-md border border-app-outline-variant divide-y divide-app-outline-variant/60 bg-app-surface-container-lowest">
                {devices.map((dev) => {
                  const isCurrent = dev.id === currentDeviceId;
                  const busy = Boolean(removingDeviceIds[dev.id]);
                  return (
                    <div
                      key={dev.id}
                      className="px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-md"
                    >
                      <div className="flex items-center gap-gutter-md min-w-0">
                        <Icon
                          name={
                            dev.platform === 'android' || dev.platform === 'ios'
                              ? 'smartphone'
                              : 'computer'
                          }
                          size={20}
                          className="text-app-primary"
                        />
                        <div className="min-w-0">
                          <p className="font-title text-label-lg text-app-on-surface truncate">
                            {dev.deviceLabel}{' '}
                            {isCurrent && (
                              <span className="ml-1 px-1.5 py-0.5 rounded bg-app-primary-container text-app-on-primary-container font-label text-[11px]">
                                Questo dispositivo
                              </span>
                            )}
                          </p>
                          <p className="font-label text-label-md text-app-on-surface-variant truncate">
                            {dev.token
                              ? dev.notificationsEnabled
                                ? 'Token FCM attivo'
                                : 'Token registrato (in pausa)'
                              : 'Nessun token push attivo'}{' '}
                            • {dev.timezone}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteDevice(dev.id)}
                        className="px-2.5 py-1 rounded border border-app-outline-variant text-app-error font-label text-label-md hover:bg-app-error-container/15 disabled:opacity-50 cursor-pointer shrink-0"
                      >
                        {busy ? 'Rimozione...' : 'Rimuovi'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <footer className="px-gutter-xl py-gutter-md bg-app-surface-container-low border-t border-app-outline-variant flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-gutter-lg py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 cursor-pointer"
          >
            Chiudi
          </button>
        </footer>
      </section>
    </div>
  );
};

const PreferenceToggleRow: React.FC<{
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}> = ({ label, description, checked, disabled = false, onToggle }) => (
  <div className="px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-md">
    <div className="min-w-0">
      <p
        className={`font-title text-label-lg ${
          disabled ? 'text-app-on-surface-variant' : 'text-app-on-surface'
        }`}
      >
        {label}
      </p>
      <p className="font-body text-label-md text-app-on-surface-variant">
        {description}
      </p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-6 w-11 shrink-0 rounded-full border-2 border-transparent transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
        checked ? 'bg-app-primary' : 'bg-app-outline-variant'
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-app-surface-container-lowest shadow transition-transform duration-150 ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  </div>
);
