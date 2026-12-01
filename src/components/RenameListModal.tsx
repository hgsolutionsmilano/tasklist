import React from 'react';
import { TaskList } from '../types';
import {
  LIST_NAME_MAX_LENGTH,
  validateListName,
} from '../utils/listValidation';
import { getListColorClasses } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface RenameListModalProps {
  open: boolean;
  list: TaskList | null;
  existingLists: TaskList[];
  onClose: () => void;
  onSave: (listId: string, newName: string) => Promise<void>;
}

export const RenameListModal: React.FC<RenameListModalProps> = ({
  open,
  list,
  existingLists,
  onClose,
  onSave,
}) => {
  const [name, setName] = React.useState('');
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [isSaving, setIsSaving] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (open && list) {
      setName(list.name);
      setErrorMessage(null);
      setIsSaving(false);
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 20);
      return () => window.clearTimeout(timer);
    }
  }, [open, list]);

  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, isSaving, onClose]);

  if (!open || !list) return null;

  const trimmedLength = name.trim().length;
  const colorClasses = getListColorClasses(list.color);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;

    const validation = validateListName(name, existingLists, list.id);
    if (!validation.valid) {
      setErrorMessage(validation.error ?? 'Nome lista non valido.');
      return;
    }

    setErrorMessage(null);
    setIsSaving(true);
    try {
      await onSave(list.id, validation.sanitizedName);
      onClose();
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Impossibile rinominare la lista. Riprova.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="rename-list-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSaving) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-md rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-xl overflow-hidden">
        <div className="px-gutter-lg py-gutter-md border-b border-app-outline-variant flex items-center justify-between gap-gutter-sm">
          <div className="flex items-center gap-gutter-sm min-w-0">
            <span
              className={`w-3 h-3 rounded-full shrink-0 ${colorClasses.dot}`}
            />
            <h2
              id="rename-list-modal-title"
              className="font-headline text-title-lg text-app-on-surface truncate"
            >
              Rinomina lista
            </h2>
          </div>
          <button
            type="button"
            disabled={isSaving}
            aria-label="Chiudi"
            onClick={onClose}
            className="w-8 h-8 rounded inline-flex items-center justify-center text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer disabled:opacity-40"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-gutter-lg flex flex-col gap-gutter-md">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="rename-list-input"
                className="font-label text-label-md text-app-on-surface-variant"
              >
                Nome della lista
              </label>
              <span
                className={`font-mono text-[11px] tabular-nums ${
                  trimmedLength > LIST_NAME_MAX_LENGTH
                    ? 'text-app-error font-medium'
                    : 'text-app-on-surface-variant'
                }`}
              >
                {trimmedLength}/{LIST_NAME_MAX_LENGTH}
              </span>
            </div>
            <input
              id="rename-list-input"
              ref={inputRef}
              type="text"
              disabled={isSaving}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (errorMessage) setErrorMessage(null);
              }}
              placeholder="Inserisci il nome della lista..."
              aria-invalid={Boolean(errorMessage)}
              className={`w-full px-3 py-2 rounded border bg-app-surface-container-low font-body text-body-md text-app-on-surface placeholder:text-app-outline focus:outline-none transition-colors disabled:opacity-60 ${
                errorMessage
                  ? 'border-app-error focus:border-app-error'
                  : 'border-app-outline-variant focus:border-app-primary focus:bg-app-surface-container-lowest'
              }`}
            />
            {errorMessage && (
              <p
                role="alert"
                className="font-label text-label-md text-app-error flex items-center gap-1.5 mt-0.5"
              >
                <Icon name="error" size={15} className="shrink-0" />
                <span>{errorMessage}</span>
              </p>
            )}
          </div>

          <div className="flex items-center justify-end gap-gutter-sm pt-2 border-t border-app-outline-variant/60">
            <button
              type="button"
              disabled={isSaving}
              onClick={onClose}
              className="px-gutter-md py-gutter-xs rounded border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-lg text-app-on-surface hover:bg-app-surface-container transition-colors cursor-pointer disabled:opacity-50"
            >
              Annulla
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex items-center justify-center gap-2 px-gutter-md py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 transition-colors cursor-pointer disabled:opacity-60"
            >
              {isSaving ? (
                <>
                  <Icon name="sync" size={16} className="animate-spin" />
                  <span>Salvataggio...</span>
                </>
              ) : (
                <span>Salva</span>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
