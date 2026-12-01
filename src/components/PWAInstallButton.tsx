import React from 'react';
import { PWAInstallState } from '../hooks/usePWAInstall';
import { Icon } from './Icon';

interface PWAInstallButtonProps {
  pwa: PWAInstallState;
  variant?: 'sidebar' | 'compact' | 'card';
  onInstalledToast?: (msg: string) => void;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  pwa,
  variant = 'sidebar',
  onInstalledToast,
}) => {
  const [showIosGuide, setShowIosGuide] = React.useState(false);

  if (pwa.isInstalled) {
    return null;
  }

  const canPromptNative = pwa.isInstallable;
  const canShowIosHint = pwa.isIos && !pwa.isInstalled;

  if (!canPromptNative && !canShowIosHint) {
    return null;
  }

  const handleClick = async () => {
    if (canPromptNative) {
      const outcome = await pwa.promptInstall();
      if (outcome === 'accepted') {
        onInstalledToast?.('Tasklist installata sul dispositivo');
      }
      return;
    }
    if (canShowIosHint) {
      setShowIosGuide((p) => !p);
    }
  };

  if (variant === 'compact') {
    return (
      <div className="relative">
        <button
          type="button"
          onClick={() => void handleClick()}
          aria-label="Installa app Tasklist"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-app-primary-container text-app-on-primary-container font-label text-label-md hover:opacity-90 transition-opacity cursor-pointer whitespace-nowrap"
        >
          <Icon name={canShowIosHint ? 'ios_share' : 'install_mobile'} size={16} />
          <span>Installa</span>
        </button>
        {showIosGuide && (
          <IosInstallGuidePopover onClose={() => setShowIosGuide(false)} />
        )}
      </div>
    );
  }

  if (variant === 'card') {
    return (
      <div className="p-gutter-md rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col gap-gutter-sm">
        <div className="flex items-center justify-between gap-gutter-md">
          <div className="flex items-center gap-gutter-sm min-w-0">
            <Icon name="install_desktop" size={20} className="text-app-primary" />
            <div className="min-w-0">
              <p className="font-title text-label-lg text-app-on-surface">
                Installa Tasklist sul dispositivo
              </p>
              <p className="font-body text-label-md text-app-on-surface-variant">
                {canShowIosHint
                  ? 'Aggiungi alla schermata Home per accesso standalone e notifiche push iOS.'
                  : 'Avvia Tasklist come app autonoma con icona dedicata e supporto offline.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleClick()}
            className="px-gutter-md py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-md hover:opacity-90 cursor-pointer shrink-0 whitespace-nowrap"
          >
            {canShowIosHint ? 'Come installare' : 'Installa app'}
          </button>
        </div>
        {showIosGuide && (
          <div className="pt-gutter-sm border-t border-app-outline-variant font-body text-label-md text-app-on-surface-variant flex flex-col gap-1">
            <p className="font-title text-app-on-surface">
              Su Safari (iPhone / iPad):
            </p>
            <p>
              1. Tocca il pulsante <strong>Condividi</strong> nella barra di Safari.
            </p>
            <p>
              2. Scorri e seleziona <strong>Aggiungi alla schermata Home</strong>.
            </p>
            <p>
              3. Apri Tasklist dalla schermata Home per usarla in modalità standalone.
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => void handleClick()}
        className="w-full flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm rounded border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface hover:bg-app-surface-container transition-colors font-label text-label-lg cursor-pointer"
      >
        <span className="flex items-center gap-gutter-sm truncate">
          <Icon
            name={canShowIosHint ? 'ios_share' : 'download_for_offline'}
            size={18}
            className="text-app-primary"
          />
          <span className="truncate">
            {canShowIosHint ? 'Installa su iOS' : 'Installa Tasklist'}
          </span>
        </span>
        <Icon name="arrow_forward" size={15} className="text-app-on-surface-variant" />
      </button>
      {showIosGuide && (
        <IosInstallGuidePopover onClose={() => setShowIosGuide(false)} />
      )}
    </div>
  );
};

const IosInstallGuidePopover: React.FC<{ onClose: () => void }> = ({
  onClose,
}) => (
  <div className="mt-2 p-gutter-md rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col gap-gutter-xs z-30">
    <div className="flex items-center justify-between gap-2">
      <span className="font-title text-label-lg text-app-on-surface">
        Installa su iPhone / iPad
      </span>
      <button
        type="button"
        aria-label="Chiudi guida iOS"
        onClick={onClose}
        className="text-app-on-surface-variant hover:text-app-on-surface cursor-pointer"
      >
        <Icon name="close" size={16} />
      </button>
    </div>
    <p className="font-body text-label-md text-app-on-surface-variant">
      In Safari tocca <strong>Condividi</strong> e poi{' '}
      <strong>Aggiungi alla schermata Home</strong> per avviare Tasklist come app
      standalone e abilitare le notifiche push (iOS 16.4+).
    </p>
  </div>
);
