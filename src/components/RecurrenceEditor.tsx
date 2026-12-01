import React from 'react';
import { RecurrenceRule, RecurrenceType } from '../types';
import { buildRecurrenceLabel, WEEKDAY_LETTERS } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface RecurrenceEditorProps {
  value: RecurrenceRule;
  onChange: (next: RecurrenceRule) => void;
  variant?: 'desktop' | 'mobile' | 'compact';
}

export const RecurrenceEditor: React.FC<RecurrenceEditorProps> = ({
  value,
  onChange,
  variant = 'desktop',
}) => {
  const [showCustom, setShowCustom] = React.useState(
    value.type === 'weekly' || value.type === 'custom'
  );

  const selectType = (type: RecurrenceType) => {
    if (type === 'none') {
      setShowCustom(false);
      onChange(buildRecurrenceLabel('none'));
    } else if (type === 'daily') {
      setShowCustom(false);
      onChange(buildRecurrenceLabel('daily'));
    } else if (type === 'weekly') {
      setShowCustom(true);
      const currentDays = value.weekdays && value.weekdays.length > 0 ? value.weekdays : [4];
      onChange(buildRecurrenceLabel('weekly', currentDays));
    } else if (type === 'monthly') {
      setShowCustom(false);
      onChange(buildRecurrenceLabel('monthly', [], value.dayOfMonth ?? 1));
    } else {
      setShowCustom(true);
      onChange(buildRecurrenceLabel('custom', [], 1, value.intervalDays ?? 3));
    }
  };

  const toggleWeekday = (dayIdx: number) => {
    const current = value.weekdays ?? [];
    const exists = current.includes(dayIdx);
    const nextDays = exists
      ? current.filter((d) => d !== dayIdx)
      : [...current, dayIdx];
    if (nextDays.length === 0) {
      onChange(buildRecurrenceLabel('weekly', [dayIdx]));
      return;
    }
    onChange(buildRecurrenceLabel('weekly', nextDays));
  };

  const isMobile = variant === 'mobile';

  return (
    <div
      className={`${
        isMobile ? 'p-gutter-md' : 'p-gutter-lg'
      } rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col gap-gutter-md`}
    >
      <div className="flex items-center justify-between gap-gutter-sm">
        <div className="flex items-center gap-gutter-sm">
          <Icon name="repeat" size={18} className="text-app-primary" />
          <span className="font-title text-title-md text-app-on-surface">
            {isMobile ? 'Ricorrenza' : 'Ripeti attività'}
          </span>
        </div>
        <span className="font-label text-label-md text-app-primary whitespace-nowrap">
          {value.label}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-gutter-sm">
        {(
          [
            { type: 'none', label: 'Mai' },
            { type: 'daily', label: 'Ogni giorno' },
            { type: 'weekly', label: 'Ogni settimana' },
            { type: 'monthly', label: 'Ogni mese' },
          ] as const
        ).map((opt) => {
          const active = value.type === opt.type;
          return (
            <button
              key={opt.type}
              type="button"
              aria-pressed={active}
              onClick={() => selectType(opt.type)}
              className={`px-gutter-md py-gutter-xs rounded-full font-label text-label-md whitespace-nowrap transition-colors duration-100 cursor-pointer ${
                active
                  ? 'bg-app-primary text-app-on-primary'
                  : 'border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface hover:bg-app-surface-container'
              }`}
            >
              {opt.label}
            </button>
          );
        })}

        {variant !== 'mobile' && (
          <button
            type="button"
            aria-pressed={value.type === 'custom' || showCustom}
            onClick={() => {
              if (value.type === 'none' || value.type === 'daily') {
                selectType('custom');
              } else {
                setShowCustom((prev) => !prev);
              }
            }}
            className={`px-gutter-md py-gutter-xs rounded-full font-label text-label-md whitespace-nowrap transition-colors duration-100 cursor-pointer ${
              value.type === 'custom'
                ? 'bg-app-primary text-app-on-primary'
                : 'border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface hover:bg-app-surface-container'
            }`}
          >
            Personalizza...
          </button>
        )}
      </div>

      {(value.type === 'weekly' || (showCustom && value.type !== 'monthly' && value.type !== 'none' && value.type !== 'daily')) && (
        <div className="flex flex-col gap-gutter-sm pt-gutter-xs">
          {value.type === 'weekly' && (
            <div className="grid grid-cols-7 gap-gutter-xs">
              {WEEKDAY_LETTERS.map((letter, idx) => {
                const selected = (value.weekdays ?? []).includes(idx);
                return (
                  <button
                    key={idx}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => toggleWeekday(idx)}
                    className={`h-8 rounded-full font-label text-label-md transition-colors duration-100 cursor-pointer ${
                      selected
                        ? 'bg-app-primary text-app-on-primary'
                        : 'bg-app-surface-container-lowest border border-app-outline-variant text-app-on-surface hover:bg-app-surface-container'
                    }`}
                  >
                    {letter}
                  </button>
                );
              })}
            </div>
          )}

          {value.type === 'custom' && (
            <div className="flex items-center gap-gutter-sm flex-wrap">
              <span className="font-label text-label-md text-app-on-surface-variant">
                Ripeti ogni
              </span>
              <input
                type="number"
                min={2}
                max={90}
                value={value.intervalDays ?? 3}
                onChange={(e) => {
                  const val = Math.max(2, Math.min(90, Number(e.target.value) || 2));
                  onChange(buildRecurrenceLabel('custom', [], 1, val));
                }}
                className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
              />
              <span className="font-label text-label-md text-app-on-surface-variant">
                giorni
              </span>
            </div>
          )}
        </div>
      )}

      {value.type === 'monthly' && showCustom && (
        <div className="flex items-center gap-gutter-sm pt-gutter-xs">
          <span className="font-label text-label-md text-app-on-surface-variant">
            Giorno del mese:
          </span>
          <input
            type="number"
            min={1}
            max={28}
            value={value.dayOfMonth ?? 1}
            onChange={(e) => {
              const val = Math.max(1, Math.min(28, Number(e.target.value) || 1));
              onChange(buildRecurrenceLabel('monthly', [], val));
            }}
            className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
          />
        </div>
      )}
    </div>
  );
};
