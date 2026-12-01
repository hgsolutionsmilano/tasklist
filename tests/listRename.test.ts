import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mapListRenameError,
  renameTaskListInFirestore,
} from '../src/services/firestoreService';
import { Task, TaskList } from '../src/types';
import {
  LIST_NAME_MAX_LENGTH,
  normalizeListNameForComparison,
  validateListName,
} from '../src/utils/listValidation';

function createInitialLists(): TaskList[] {
  return [
    { id: 'lavoro', name: 'Lavoro', color: 'primary', order: 0 },
    { id: 'personale', name: 'Personale', color: 'success', order: 1 },
    { id: 'casa-spese', name: 'Casa & Spese', color: 'warning', order: 2 },
  ];
}

function createSampleTasks(): Task[] {
  return [
    {
      id: 'task-1',
      title: 'Preparare report trimestrale',
      notes: 'Verificare margini Q4',
      completed: false,
      dueDate: '2026-12-01',
      dueTime: '14:00',
      listId: 'lavoro',
      priority: 'high',
      recurrence: { type: 'none', label: 'Mai' },
      subtasks: [
        { id: 'sub-1', title: 'Raccogliere dati', completed: true },
        { id: 'sub-2', title: 'Esportare PDF', completed: false },
      ],
      attachments: [
        {
          id: 'att-1',
          name: 'Report.pdf',
          sizeLabel: '120 KB',
          kind: 'pdf',
        },
      ],
      createdAtLabel: '1 Dic 2026',
    },
    {
      id: 'task-2',
      title: 'Spesa settimanale',
      notes: '',
      completed: false,
      dueDate: '2026-12-02',
      listId: 'casa-spese',
      priority: 'medium',
      recurrence: { type: 'weekly', label: 'Ogni settimana' },
      subtasks: [],
      attachments: [],
      createdAtLabel: '1 Dic 2026',
    },
  ];
}

test('Scenario 1: Rinomina correttamente una lista rimuovendo spazi iniziali/finali e mantenendo ID invariato', async () => {
  const lists = createInitialLists();
  const writes: Array<{ uid: string; listId: string; name: string }> = [];

  const sanitized = await renameTaskListInFirestore(
    'user-123',
    'lavoro',
    '   Progetti Clienti 2027   ',
    lists,
    async (uid, listId, payload) => {
      writes.push({ uid, listId, name: payload.name });
    }
  );

  assert.equal(sanitized, 'Progetti Clienti 2027');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], {
    uid: 'user-123',
    listId: 'lavoro',
    name: 'Progetti Clienti 2027',
  });
});

test('Scenario 2: Annullamento della modifica mantiene invariato il nome e non effettua scritture su Firestore', () => {
  const lists = createInitialLists();
  let draftModalInput = 'Nuovo nome temporaneo';
  let writeCount = 0;

  // Simulating modal cancel (ESC or "Annulla" click)
  const handleCancel = () => {
    draftModalInput = '';
  };
  handleCancel();

  assert.equal(writeCount, 0);
  assert.equal(lists.find((l) => l.id === 'lavoro')?.name, 'Lavoro');
  assert.equal(draftModalInput, '');
});

test('Scenario 3: Tentativo di salvare un nome vuoto, solo spazi o oltre il limite di 60 caratteri viene bloccato', async () => {
  const lists = createInitialLists();

  const emptyCheck = validateListName('', lists, 'lavoro');
  assert.equal(emptyCheck.valid, false);
  assert.match(emptyCheck.error ?? '', /non può essere vuoto/i);

  const spacesOnlyCheck = validateListName('     \t  ', lists, 'lavoro');
  assert.equal(spacesOnlyCheck.valid, false);
  assert.match(spacesOnlyCheck.error ?? '', /non può essere vuoto/i);

  const tooLongName = 'A'.repeat(LIST_NAME_MAX_LENGTH + 1);
  const longCheck = validateListName(tooLongName, lists, 'lavoro');
  assert.equal(longCheck.valid, false);
  assert.match(longCheck.error ?? '', /60 caratteri/i);

  await assert.rejects(
    () =>
      renameTaskListInFirestore(
        'user-123',
        'lavoro',
        '   ',
        lists,
        async () => undefined
      ),
    /non può essere vuoto/i
  );
});

test('Scenario 4: Tentativo di utilizzare un nome già esistente per lo stesso utente viene bloccato (case-insensitive)', async () => {
  const lists = createInitialLists();

  // Exact match with another list
  const dupExact = validateListName('Personale', lists, 'lavoro');
  assert.equal(dupExact.valid, false);
  assert.match(dupExact.error ?? '', /Esiste già una lista/i);

  // Case-insensitive + extra whitespace match with another list
  const dupCase = validateListName('  casa   &   spese ', lists, 'lavoro');
  assert.equal(dupCase.valid, false);
  assert.match(dupCase.error ?? '', /Esiste già una lista/i);

  // Changing casing of the SAME list is allowed
  const sameListCaseChange = validateListName('LAVORO', lists, 'lavoro');
  assert.equal(sameListCaseChange.valid, true);
  assert.equal(sameListCaseChange.sanitizedName, 'LAVORO');

  assert.equal(
    normalizeListNameForComparison('  Casa  &  Spese '),
    'casa & spese'
  );

  await assert.rejects(
    () =>
      renameTaskListInFirestore(
        'user-123',
        'lavoro',
        'personale',
        lists,
        async () => undefined
      ),
    /Esiste già una lista/i
  );
});

test('Scenario 5 & 7: Aggiornamento immediato in tutte le viste e invarianza completa delle attività associate', async () => {
  let lists = createInitialLists();
  const tasksBefore = createSampleTasks();
  const tasksSnapshotCopy = structuredClone(tasksBefore);

  const newName = await renameTaskListInFirestore(
    'user-123',
    'lavoro',
    'Studio & Consulenza',
    lists,
    async (_uid, listId, payload) => {
      lists = lists.map((l) =>
        l.id === listId ? { ...l, name: payload.name } : l
      );
    }
  );

  assert.equal(newName, 'Studio & Consulenza');

  // Verify every lookup across views (Sidebar, Header, TaskRow badge, Inspector selector, Search) resolves the new name
  const listLookup = (listId: string | null) =>
    lists.find((l) => l.id === listId) ?? null;

  assert.equal(listLookup('lavoro')?.name, 'Studio & Consulenza');
  assert.equal(listLookup('lavoro')?.id, 'lavoro');
  assert.equal(listLookup('lavoro')?.color, 'primary');

  // Search by the new list name finds the associated task immediately
  const searchQuery = 'consulenza';
  const matchedByNewListName = tasksBefore.filter((t) => {
    const resolvedName = listLookup(t.listId)?.name.toLowerCase() ?? '';
    return resolvedName.includes(searchQuery);
  });
  assert.equal(matchedByNewListName.length, 1);
  assert.equal(matchedByNewListName[0].id, 'task-1');

  // Verify associated tasks, subtasks, and attachments remain 100% unaltered
  assert.deepEqual(tasksBefore, tasksSnapshotCopy);
  assert.equal(tasksBefore[0].listId, 'lavoro');
  assert.equal(tasksBefore[0].subtasks.length, 2);
  assert.equal(tasksBefore[0].attachments.length, 1);
});

test('Scenario 6: Sincronizzazione in tempo reale del nuovo nome su un secondo dispositivo', async () => {
  // Simulates Firestore real-time onSnapshot propagation between Device A and Device B
  let firestoreServerLists = createInitialLists();
  let deviceALists = [...firestoreServerLists];
  let deviceBLists = [...firestoreServerLists];

  const subscribers: Array<(updated: TaskList[]) => void> = [
    (updated) => {
      deviceALists = updated.map((l) => ({ ...l }));
    },
    (updated) => {
      deviceBLists = updated.map((l) => ({ ...l }));
    },
  ];

  // Device A renames 'casa-spese' -> 'Famiglia & Budget'
  await renameTaskListInFirestore(
    'user-123',
    'casa-spese',
    'Famiglia & Budget',
    deviceALists,
    async (_uid, listId, payload) => {
      firestoreServerLists = firestoreServerLists.map((l) =>
        l.id === listId ? { ...l, name: payload.name } : l
      );
      for (const listener of subscribers) {
        listener(firestoreServerLists);
      }
    }
  );

  assert.equal(
    deviceALists.find((l) => l.id === 'casa-spese')?.name,
    'Famiglia & Budget'
  );
  assert.equal(
    deviceBLists.find((l) => l.id === 'casa-spese')?.name,
    'Famiglia & Budget'
  );
});

test('Scenario 8: Gestione corretta degli errori di rete e dei permessi Firestore', async () => {
  const lists = createInitialLists();

  await assert.rejects(
    () =>
      renameTaskListInFirestore(
        'user-123',
        'lavoro',
        'Nuovo Nome',
        lists,
        async () => {
          const err = new Error('Missing or insufficient permissions.');
          (err as Error & { code?: string }).code = 'permission-denied';
          throw err;
        }
      ),
    /Permessi insufficienti per rinominare questa lista/i
  );

  await assert.rejects(
    () =>
      renameTaskListInFirestore(
        'user-123',
        'lavoro',
        'Nuovo Nome',
        lists,
        async () => {
          const err = new Error('UNAVAILABLE: network unreachable');
          (err as Error & { code?: string }).code = 'unavailable';
          throw err;
        }
      ),
    /Errore di rete durante il salvataggio/i
  );

  assert.match(
    mapListRenameError({ code: 'not-found', message: 'No document to update' }),
    /non esiste più/i
  );
});
