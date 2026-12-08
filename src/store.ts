import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Tiny JSON-file persistence with atomic replace. ROAM's state is a handful
 * of tour sessions, so a database would be overkill; what matters is that a
 * server restart mid-tour resumes at the right stop.
 */
export class JsonStore<T extends object> {
  private data: T;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;

  readonly file: string;

  private constructor(file: string, initial: T) {
    this.file = file;
    this.data = initial;
  }

  static async open<T extends object>(file: string, fallback: T): Promise<JsonStore<T>> {
    let initial = fallback;
    try {
      initial = JSON.parse(await readFile(file, 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return new JsonStore(file, initial);
  }

  /** In-memory store, for tests and the simulator. */
  static memory<T extends object>(initial: T): JsonStore<T> {
    return new JsonStore('', initial);
  }

  get value(): T {
    return this.data;
  }

  /** Mutate and persist. Writes are serialised and coalesced. */
  update(mutator: (data: T) => void): Promise<void> {
    mutator(this.data);
    if (!this.file) return Promise.resolve();
    this.dirty = true;
    this.writing = this.writing.then(() => this.flush());
    return this.writing;
  }

  private async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data, null, 2));
    await rename(tmp, this.file);
  }
}
