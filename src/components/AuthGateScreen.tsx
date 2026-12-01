import React from 'react';
import { Icon } from './Icon';

interface AuthGateScreenProps {
  loading: boolean;
  error: string | null;
  onSignIn: () => void;
}

export const AuthGateScreen: React.FC<AuthGateScreenProps> = ({
  loading,
  error,
  onSignIn,
}) => {
  return (
    <div className="min-h-screen bg-app-surface text-app-on-surface flex items-center justify-center p-gutter-lg">
      <div className="w-full max-w-md rounded-lg bg-app-surface-container-lowest border border-app-outline-variant p-gutter-xl flex flex-col gap-gutter-xl">
        <div className="flex items-center gap-gutter-md">
          <div className="w-10 h-10 rounded bg-app-primary text-app-on-primary flex items-center justify-center">
            <Icon name="check_circle" size={22} filled />
          </div>
          <div>
            <h1 className="font-headline text-headline-lg text-app-on-surface">
              TempoList
            </h1>
            <p className="font-label text-label-md text-app-on-surface-variant">
              Attività quotidiane, ricorrenze e allegati sincronizzati
            </p>
          </div>
        </div>

        <div className="p-gutter-lg rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col gap-gutter-md">
          <div className="flex items-start gap-gutter-md">
            <Icon name="lock" size={18} className="text-app-primary mt-0.5" />
            <div className="flex flex-col gap-gutter-xs">
              <p className="font-title text-title-md text-app-on-surface">
                Spazio personale privato
              </p>
              <p className="font-body text-body-md text-app-on-surface-variant">
                Accedi con Google per sincronizzare liste, ricorrenze, sotto-attività e
                allegati in tempo reale su desktop e mobile.
              </p>
            </div>
          </div>
        </div>

        {error && (
          <div className="p-gutter-md rounded bg-app-error-container/20 border border-app-error/30 text-app-error font-body text-body-md">
            {error}
          </div>
        )}

        <button
          type="button"
          disabled={loading}
          onClick={onSignIn}
          className="w-full inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-md rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 disabled:opacity-60 transition-opacity cursor-pointer"
        >
          <Icon name="login" size={20} />
          <span>{loading ? 'Accesso in corso...' : 'Accedi con Google'}</span>
        </button>
      </div>
    </div>
  );
};
