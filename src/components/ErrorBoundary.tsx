import React from 'react';
import { Icon } from './Icon';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    let readable = error.message || 'Si è verificato un errore imprevisto.';
    try {
      const parsed = JSON.parse(error.message) as { error?: string; path?: string };
      if (parsed && parsed.error) {
        readable = parsed.error.includes('Quota exceeded')
          ? 'Quota giornaliera Firestore superata. Riprova domani oppure verifica il piano Firebase.'
          : `Errore di sincronizzazione (${parsed.path ?? 'Firestore'}): ${parsed.error}`;
      }
    } catch {
      // Keep original message
    }
    return { hasError: true, message: readable };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-app-surface text-app-on-surface flex items-center justify-center p-gutter-xl">
          <div className="w-full max-w-md rounded-lg bg-app-surface-container-lowest border border-app-outline-variant p-gutter-xl flex flex-col gap-gutter-lg">
            <div className="flex items-center gap-gutter-md text-app-error">
              <Icon name="error" size={24} filled />
              <h1 className="font-headline text-headline-md text-app-on-surface">
                Errore applicativo
              </h1>
            </div>
            <p className="font-body text-body-md text-app-on-surface-variant break-words">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-gutter-lg py-gutter-sm rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 cursor-pointer self-start"
            >
              Ricarica TempoList
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
