import React from 'react';
import { RecurrenceRule, RecurrenceType, RecurrenceUnit } from '../types';
import {
  buildRecurrenceRule,
  getMondayWeekdayIndexFromIso,
  parseIsoDateParts,
} from '../utils/recurrenceEngine';
import { getLocalTodayIso, WEEKDAY_LETTERS } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface RecurrenceEditorProps {
  value: RecurrenceRule;
  onChange: (next: RecurrenceRule) => void;
  variant?: 'desktop' | 'mobile' | 'compact';
  referenceDate?: string | null;
}

export const RecurrenceEditor: React.FC<RecurrenceEditorProps> = ({
  value,
  onChange,
  variant = 'desktop',
  referenceDate,
}) => {
  const effectiveRefDate = referenceDate || getLocalTodayIso();

  const [showCustom, setShowCustom] = React.useState(
    value.type === 'weekly' ||
      value.type === 'monthly' ||
      value.type === 'yearly' ||
      value.type === 'custom'
  );

  React.useEffect(() => {
    if (value.type === 'weekly' || value.type === 'custom') {
      setShowCustom(true);
    }
  }, [value.type]);

  const selectType = (type: RecurrenceType) => {
    if (type === 'none') {
      setShowCustom(false);
      onChange(buildRecurrenceRule('none'));
    } else if (type === 'daily') {
      setShowCustom(false);
      onChange(
        buildRecurrenceRule('daily', {
          interval: 1,
          referenceDate: effectiveRefDate,
        })
      );
    } else if (type === 'weekly') {
      setShowCustom(true);
      const currentDays =
        value.weekdays && value.weekdays.length > 0
          ? value.weekdays
          : [getMondayWeekdayIndexFromIso(effectiveRefDate)];
      onChange(
        buildRecurrenceRule('weekly', {
          weekdays: currentDays,
          interval: value.type === 'weekly' ? value.interval ?? 1 : 1,
          referenceDate: effectiveRefDate,
        })
      );
    } else if (type === 'monthly') {
      setShowCustom(true);
      const defaultDay = parseIsoDateParts(effectiveRefDate).day;
      onChange(
        buildRecurrenceRule('monthly', {
          dayOfMonth: value.dayOfMonth ?? defaultDay,
          interval: value.type === 'monthly' ? value.interval ?? 1 : 1,
          referenceDate: effectiveRefDate,
        })
      );
    } else if (type === 'yearly') {
      setShowCustom(true);
      const parts = parseIsoDateParts(effectiveRefDate);
      onChange(
        buildRecurrenceRule('yearly', {
          monthOfYear: value.monthOfYear ?? parts.month,
          dayOfMonth: value.dayOfMonth ?? parts.day,
          interval: value.type === 'yearly' ? value.interval ?? 1 : 1,
          referenceDate: effectiveRefDate,
        })
      );
    } else {
      setShowCustom(true);
      onChange(
        buildRecurrenceRule('custom', {
          interval: value.interval ?? value.intervalDays ?? 2,
          unit: value.unit ?? 'days',
          referenceDate: effectiveRefDate,
        })
      );
    }
  };

  const toggleWeekday = (dayIdx: number) => {
    const current = value.weekdays ?? [];
    const exists = current.includes(dayIdx);
    const nextDays = exists
      ? current.filter((d) => d !== dayIdx)
      : [...current, dayIdx];
    const resolvedDays = nextDays.length === 0 ? [dayIdx] : nextDays;
    onChange(
      buildRecurrenceRule('weekly', {
        weekdays: resolvedDays,
        interval: value.interval ?? 1,
        referenceDate: effectiveRefDate,
      })
    );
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
        <span className="font-label text-label-md text-app-primary truncate max-w-[190px]">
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
            { type: 'yearly', label: 'Ogni anno' },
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

        <button
          type="button"
          aria-pressed={value.type === 'custom'}
          onClick={() => {
            if (value.type !== 'custom') {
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
      </div>

      {value.type === 'weekly' && (
        <div className="flex flex-col gap-gutter-sm pt-gutter-xs">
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
          <div className="flex items-center gap-gutter-sm flex-wrap">
            <span className="font-label text-label-md text-app-on-surface-variant">
              Ogni
            </span>
            <input
              type="number"
              min={1}
              max={52}
              aria-label="Intervallo settimane"
              value={value.interval ?? 1}
              onChange={(e) => {
                const val = Math.max(1, Math.min(52, Number(e.target.value) || 1));
                onChange(
                  buildRecurrenceRule('weekly', {
                    weekdays: value.weekdays ?? [],
                    interval: val,
                    referenceDate: effectiveRefDate,
                  })
                );
              }}
              className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
            />
            <span className="font-label text-label-md text-app-on-surface-variant">
              {(value.interval ?? 1) === 1 ? 'settimana' : 'settimane'}
            </span>
          </div>
        </div>
      )}

      {value.type === 'monthly' && showCustom && (
        <div className="flex flex-wrap items-center gap-gutter-md pt-gutter-xs">
          <div className="flex items-center gap-gutter-sm">
            <span className="font-label text-label-md text-app-on-surface-variant">
              Giorno:
            </span>
            <input
              type="number"
              min={1}
              max={31}
              aria-label="Giorno del mese"
              value={value.dayOfMonth ?? parseIsoDateParts(effectiveRefDate).day}
              onChange={(e) => {
                const val = Math.max(1, Math.min(31, Number(e.target.value) || 1));
                onChange(
                  buildRecurrenceRule('monthly', {
                    dayOfMonth: val,
                    interval: value.interval ?? 1,
                    referenceDate: effectiveRefDate,
                  })
                );
              }}
              className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
            />
          </div>
          <div className="flex items-center gap-gutter-sm">
            <span className="font-label text-label-md text-app-on-surface-variant">
              Ogni
            </span>
            <input
              type="number"
              min={1}
              max={24}
              aria-label="Intervallo mesi"
              value={value.interval ?? 1}
              onChange={(e) => {
                const val = Math.max(1, Math.min(24, Number(e.target.value) || 1));
                onChange(
                  buildRecurrenceRule('monthly', {
                    dayOfMonth: value.dayOfMonth ?? parseIsoDateParts(effectiveRefDate).day,
                    interval: val,
                    referenceDate: effectiveRefDate,
                  })
                );
              }}
              className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
            />
            <span className="font-label text-label-md text-app-on-surface-variant">
              {(value.interval ?? 1) === 1 ? 'mese' : 'mesi'}
            </span>
          </div>
        </div>
      )}

      {value.type === 'yearly' && showCustom && (
        <div className="flex flex-wrap items-center gap-gutter-sm pt-gutter-xs">
          <span className="font-label text-label-md text-app-on-surface-variant">
            Ripeti ogni
          </span>
          <input
            type="number"
            min={1}
            max={10}
            aria-label="Intervallo anni"
            value={value.interval ?? 1}
            onChange={(e) => {
              const val = Math.max(1, Math.min(10, Number(e.target.value) || 1));
              onChange(
                buildRecurrenceRule('yearly', {
                  dayOfMonth: value.dayOfMonth,
                  monthOfYear: value.monthOfYear,
                  interval: val,
                  referenceDate: effectiveRefDate,
                })
              );
            }}
            className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
          />
          <span className="font-label text-label-md text-app-on-surface-variant">
            {(value.interval ?? 1) === 1 ? 'anno' : 'anni'}
          </span>
        </div>
      )}

      {value.type === 'custom' && showCustom && (
        <div className="flex items-center gap-gutter-sm flex-wrap pt-gutter-xs">
          <span className="font-label text-label-md text-app-on-surface-variant">
            Ripeti ogni
          </span>
          <input
            type="number"
            min={1}
            max={365}
            aria-label="Quantità intervallo personalizzato"
            value={value.interval ?? value.intervalDays ?? 2}
            onChange={(e) => {
              const val = Math.max(1, Math.min(365, Number(e.target.value) || 1));
              onChange(
                buildRecurrenceRule('custom', {
                  interval: val,
                  unit: value.unit ?? 'days',
                  referenceDate: effectiveRefDate,
                })
              );
            }}
            className="w-16 px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-mono text-mono-sm text-app-on-surface tabular-nums focus:border-app-primary focus:outline-none"
          />
          <select
            aria-label="Unità intervallo personalizzato"
            value={value.unit ?? 'days'}
            onChange={(e) => {
              const nextUnit = e.target.value as RecurrenceUnit;
              onChange(
                buildRecurrenceRule('custom', {
                  interval: value.interval ?? value.intervalDays ?? 2,
                  unit: nextUnit,
                  referenceDate: effectiveRefDate,
                })
              );
            }}
            className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-md text-app-on-surface focus:border-app-primary focus:outline-none"
          >
            <option value="days">giorni</option>
            <option value="weeks">settimane</option>
            <option value="months">mesi</option>
            <option value="years">anni</option>
          </select>
        </div>
      )}
    </div>
  );
};
