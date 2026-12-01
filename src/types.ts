export type SmartViewId = 'oggi' | 'prossimi-7' | 'inbox' | 'ricorrenti';

export type NavDestination =
  | { kind: 'smart'; id: SmartViewId }
  | { kind: 'list'; id: string };

export type MobileTab = 'oggi' | 'calendario' | 'liste' | 'ricorrenti';

export type Priority = 'none' | 'low' | 'medium' | 'high';

export type RecurrenceType = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';
export type RecurrenceUnit = 'days' | 'weeks' | 'months' | 'years';

export interface RecurrenceRule {
  type: RecurrenceType;
  /** 0 = Lun, 1 = Mar, 2 = Mer, 3 = Gio, 4 = Ven, 5 = Sab, 6 = Dom */
  weekdays?: number[];
  dayOfMonth?: number;
  monthOfYear?: number;
  intervalDays?: number;
  /** Multiplier for daily/weekly/monthly/yearly/custom intervals (default 1) */
  interval?: number;
  unit?: RecurrenceUnit;
  endDate?: string;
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
  uid?: string;
  taskId?: string;
  name: string;
  originalName?: string;
  storageName?: string;
  mimeType?: string;
  sizeBytes?: number;
  sizeLabel: string;
  kind: AttachmentKind;
  storagePath?: string;
  /** Effective binary persistence mode: Firebase Storage, inline Firestore Data URI, or Firestore chunks subcollection */
  storageMode?: 'storage' | 'firestore-inline' | 'firestore-chunks';
  chunkCount?: number;
  /** True when this attachment borrows an immutable Storage blob created on an earlier recurring occurrence */
  sharedStorageRef?: boolean;
  sourceTaskId?: string;
  sourceAttachmentId?: string;
  sha256?: string;
  uploadedAt?: string;
  /** Legacy Data URI / Base64 compatibility field (also used for lossless Firestore inline attachments <= 512 KB) */
  dataUrl?: string;
  previewText?: string;
  /** Transient binary payload kept in memory prior to upload on task creation */
  pendingUpload?: PreparedAttachment;
}

export interface PreparedAttachment {
  id: string;
  bytes: Uint8Array;
  originalName: string;
  storageName: string;
  mimeType: string;
  sizeBytes: number;
  sizeLabel: string;
  kind: AttachmentKind;
  sha256: string;
  previewUrl?: string;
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
  deleted?: boolean;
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
  /** Recurring series tracking & idempotency references */
  recurrenceSeriesId?: string | null;
  occurrenceIndex?: number;
  previousOccurrenceId?: string | null;
  nextOccurrenceId?: string | null;
}

export type NotificationLeadTime = 'at_due' | '5m' | '15m' | '30m' | '1h' | '1d';

export interface NotificationSettings {
  enabled: boolean;
  dueSoonEnabled: boolean;
  overdueEnabled: boolean;
  customRemindersEnabled: boolean;
  defaultLeadTime: NotificationLeadTime;
  timezone: string;
}

export type DevicePlatform = 'desktop' | 'android' | 'ios' | 'other';

export interface RegisteredDevice {
  id: string;
  uid: string;
  token: string;
  platform: DevicePlatform;
  browser: string;
  deviceLabel: string;
  standalone: boolean;
  permission: NotificationPermission | 'unsupported';
  notificationsEnabled: boolean;
  timezone: string;
  updatedAt?: string;
  lastSeenAt?: string;
}

export interface UserPreferences {
  theme: 'light' | 'dark';
  defaultReminder: string;
  defaultSort: SortMode;
  seeded: boolean;
  collapsedCompletedViews?: Record<string, boolean>;
  notificationSettings?: NotificationSettings;
}

export type SortMode = 'manual' | 'time' | 'priority' | 'title';
export type FilterMode = 'all' | 'with-attachments' | 'recurring' | 'high-priority';
