export type SmartViewId = 'oggi' | 'prossimi-7' | 'inbox' | 'ricorrenti';

export type NavDestination =
  | { kind: 'smart'; id: SmartViewId }
  | { kind: 'list'; id: string };

export type MobileTab = 'oggi' | 'calendario' | 'liste' | 'ricorrenti';

export type Priority = 'none' | 'low' | 'medium' | 'high';

export type RecurrenceType = 'none' | 'daily' | 'weekly' | 'monthly' | 'custom';

export interface RecurrenceRule {
  type: RecurrenceType;
  /** 0 = Lun, 1 = Mar, 2 = Mer, 3 = Gio, 4 = Ven, 5 = Sab, 6 = Dom */
  weekdays?: number[];
  dayOfMonth?: number;
  intervalDays?: number;
  label: string;
  nextOccurrence?: string;
  endCondition?: string;
}

export interface Subtask {
  id: string;
  title: string;
  completed: boolean;
}

export type AttachmentKind = 'pdf' | 'sheet' | 'image' | 'doc';

export interface Attachment {
  id: string;
  name: string;
  sizeBytes?: number;
  sizeLabel: string;
  kind: AttachmentKind;
  dataUrl?: string;
  previewText?: string;
}

export type ListColorToken = 'primary' | 'success' | 'warning' | 'tertiary' | 'error';

export interface TaskList {
  id: string;
  name: string;
  color: ListColorToken;
  order?: number;
}

export interface Task {
  id: string;
  title: string;
  notes: string;
  completed: boolean;
  completedAt?: string;
  /** ISO YYYY-MM-DD or null if in Inbox without date */
  dueDate: string | null;
  /** HH:mm */
  dueTime?: string;
  reminder?: string;
  listId: string | null; // null = Posta in arrivo
  priority: Priority;
  recurrence: RecurrenceRule;
  subtasks: Subtask[];
  attachments: Attachment[];
  attachmentCount?: number;
  createdAtLabel: string;
}

export interface UserPreferences {
  theme: 'light' | 'dark';
  defaultReminder: string;
  defaultSort: SortMode;
  seeded: boolean;
}

export type SortMode = 'manual' | 'time' | 'priority' | 'title';
export type FilterMode = 'all' | 'with-attachments' | 'recurring' | 'high-priority';
