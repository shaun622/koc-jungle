import type { EventStatus, TournamentFormatId } from '@/types/domain';
import type { VersionedEventState } from '@/logic/americanoV2/types';
import type { PairingMode } from '@/logic/americanoV2/types';
import { isAmericanoEvent } from '@/logic/eventVersions';
import { parseEventState } from '@/utils/eventSchema';

export const EVENT_CATALOG_DB_NAME = 'koc-event-catalog-v1';
export const EVENT_CATALOG_STORE_NAME = 'events';

export interface EventCatalogRecord {
  id: string;
  state: VersionedEventState;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export interface EventCatalogMetadata {
  id: string;
  name: string;
  venue: string;
  format: TournamentFormatId;
  status: EventStatus;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  startsAt: string | null;
  signupState: 'unpublished' | 'open' | 'closed' | 'cancelled';
  /** Derived display-only values; never persisted as a second roster. */
  teamCount?: number;
  teamCapacity?: number;
  rosterUnit?: 'teams' | 'players';
  americanoMode?: PairingMode;
}

export interface EventRepository {
  list(onUnreadable?: (id: string) => void): Promise<EventCatalogRecord[]>;
  get(id: string): Promise<EventCatalogRecord | null>;
  put(record: EventCatalogRecord): Promise<void>;
  delete(id: string): Promise<void>;
}

function cloneRecord(record: EventCatalogRecord): EventCatalogRecord {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(record);
  }
  return JSON.parse(JSON.stringify(record)) as EventCatalogRecord;
}

/**
 * Volatile fallback for unit tests, SSR-like environments and browsers where
 * IndexedDB is unavailable. A present-but-broken IndexedDB is not silently
 * downgraded: those errors must reach the UI rather than pretending data was
 * saved durably.
 */
export class MemoryEventRepository implements EventRepository {
  private readonly records = new Map<string, EventCatalogRecord>();

  async list(onUnreadable?: (id: string) => void): Promise<EventCatalogRecord[]> {
    return readableRecords(Array.from(this.records.values()), onUnreadable);
  }

  async get(id: string): Promise<EventCatalogRecord | null> {
    const record = this.records.get(id);
    return record ? assertRecord(cloneRecord(record)) : null;
  }

  async put(record: EventCatalogRecord): Promise<void> {
    assertRecord(record);
    this.records.set(record.id, cloneRecord(record));
  }

  async delete(id: string): Promise<void> {
    this.records.delete(id);
  }
}

class IndexedDbEventRepository implements EventRepository {
  private databasePromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory) {}

  async list(onUnreadable?: (id: string) => void): Promise<EventCatalogRecord[]> {
    const database = await this.open();
    return requestResult<EventCatalogRecord[]>(
      database.transaction(EVENT_CATALOG_STORE_NAME, 'readonly')
        .objectStore(EVENT_CATALOG_STORE_NAME)
        .getAll(),
    ).then((records) => readableRecords(records, onUnreadable));
  }

  async get(id: string): Promise<EventCatalogRecord | null> {
    const database = await this.open();
    const result = await requestResult<EventCatalogRecord | undefined>(
      database.transaction(EVENT_CATALOG_STORE_NAME, 'readonly')
        .objectStore(EVENT_CATALOG_STORE_NAME)
        .get(id),
    );
    return result ? assertRecord(cloneRecord(result)) : null;
  }

  async put(record: EventCatalogRecord): Promise<void> {
    assertRecord(record);
    await this.change(record.id, store => store.put(cloneRecord(record)));
  }

  async delete(id: string): Promise<void> {
    await this.change(id, store => store.delete(id));
  }

  // Check in the *same* transaction. An older tab must never replace a
  // newer schema it couldn't read, even after a cloud refresh or deletion.
  private async change(id: string, write: (store: IDBObjectStore) => void): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(EVENT_CATALOG_STORE_NAME, 'readwrite');
    const done = transactionComplete(transaction);
    const store = transaction.objectStore(EVENT_CATALOG_STORE_NAME);
    const current = store.get(id);
    let failure: unknown;
    current.onsuccess = () => {
      try {
        if (current.result !== undefined) assertRecord(current.result);
        write(store);
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    await done.catch(error => { throw failure ?? error; });
  }

  private open(): Promise<IDBDatabase> {
    if (this.databasePromise) return this.databasePromise;
    this.databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(EVENT_CATALOG_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(EVENT_CATALOG_STORE_NAME)) {
          database.createObjectStore(EVENT_CATALOG_STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Could not open the local event catalog.'));
      request.onblocked = () => reject(new Error('The local event catalog upgrade is blocked by another tab.'));
    });
    this.databasePromise.catch(() => { this.databasePromise = null; });
    return this.databasePromise;
  }
}

export function readableRecords(records: EventCatalogRecord[], onUnreadable?: (id: string) => void) {
  const valid: EventCatalogRecord[] = [];
  for (const record of records) {
    try {
      valid.push(assertRecord(cloneRecord(record)));
    } catch {
      onUnreadable?.(String(record?.id ?? 'unknown'));
    }
  }
  return valid;
}

function assertRecord(record: EventCatalogRecord): EventCatalogRecord {
  if (!record.id || record.state.id !== record.id) {
    throw new Error('Event catalog record id must match its event state id.');
  }
  const parsed = parseEventState(record.state);
  if (parsed.id !== record.id) throw new Error('Validated event id must match its catalog key.');
  return record;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Local event catalog request failed.'));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Local event catalog transaction failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Local event catalog transaction was cancelled.'));
  });
}

export function createEventRepository(factory: IDBFactory | undefined = globalThis.indexedDB): EventRepository {
  return factory ? new IndexedDbEventRepository(factory) : new MemoryEventRepository();
}

const eventRepository = createEventRepository();

export function listLocalEventRecords(onUnreadable?: (id: string) => void): Promise<EventCatalogRecord[]> {
  return eventRepository.list(onUnreadable);
}

export function getLocalEventRecord(id: string): Promise<EventCatalogRecord | null> {
  return eventRepository.get(id);
}

export function saveLocalEventRecord(record: EventCatalogRecord): Promise<void> {
  return eventRepository.put(record);
}

export function removeLocalEventRecord(id: string): Promise<void> {
  return eventRepository.delete(id);
}

export function metadataForRecord(record: EventCatalogRecord): EventCatalogMetadata {
  const state = record.state;
  const americano = isAmericanoEvent(state);
  const rotating = americano && state.formatConfig.pairingMode === 'rotating';
  const teamCount = rotating
    ? state.participants.filter((participant) => participant.active).length
    : state.teams.filter((team) => team.active).length;
  const teamCapacity = state.courts.length * (rotating ? 4 : 2);
  return {
    id: record.id,
    name: record.state.name,
    venue: record.state.venue ?? '',
    format: record.state.format ?? 'koc',
    status: record.state.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    archivedAt: record.archivedAt,
    startsAt: record.state.settings.publishedStartsAt ?? null,
    teamCount,
    teamCapacity,
    rosterUnit: rotating ? 'players' : 'teams',
    americanoMode: americano ? state.formatConfig.pairingMode : undefined,
    signupState: record.state.settings.publishedCancelledAt
      ? 'cancelled'
      : record.state.settings.publishedSignupId
        ? record.state.settings.publishedSignupOpen ? 'open' : 'closed'
        : 'unpublished',
  };
}
