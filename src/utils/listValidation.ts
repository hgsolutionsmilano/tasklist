import { TaskList } from '../types';

export const LIST_NAME_MAX_LENGTH = 60;

export interface ListNameValidationResult {
  valid: boolean;
  sanitizedName: string;
  error?: string;
}

/**
 * Normalizes a list name for duplicate comparison:
 * trims leading/trailing spaces, collapses internal multiple spaces, and lowercases.
 */
export function normalizeListNameForComparison(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('it-IT');
}

/**
 * Validates a list name before creating or renaming a list.
 * Rules:
 * - Trims leading and trailing spaces
 * - Rejects empty or whitespace-only names
 * - Enforces the 60-character blueprint/Firestore rule limit
 * - Prevents duplicate names among the user's existing lists (excluding `currentListId` when renaming)
 */
export function validateListName(
  rawName: string,
  existingLists: ReadonlyArray<Pick<TaskList, 'id' | 'name'>>,
  currentListId?: string
): ListNameValidationResult {
  const sanitizedName = typeof rawName === 'string' ? rawName.trim() : '';

  if (sanitizedName.length === 0) {
    return {
      valid: false,
      sanitizedName: '',
      error: 'Il nome della lista non può essere vuoto.',
    };
  }

  if (sanitizedName.length > LIST_NAME_MAX_LENGTH) {
    return {
      valid: false,
      sanitizedName,
      error: `Il nome della lista non può superare ${LIST_NAME_MAX_LENGTH} caratteri.`,
    };
  }

  const candidateKey = normalizeListNameForComparison(sanitizedName);

  const duplicate = existingLists.find(
    (list) =>
      list.id !== currentListId &&
      normalizeListNameForComparison(list.name) === candidateKey
  );

  if (duplicate) {
    return {
      valid: false,
      sanitizedName,
      error: `Esiste già una lista chiamata "${duplicate.name}".`,
    };
  }

  return {
    valid: true,
    sanitizedName,
  };
}
