import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { TourSchema, type Tour } from './schema.ts';

export async function loadTourFile(file: string): Promise<Tour> {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const parsed = TourSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid tour file ${file}:\n${issues}`);
  }
  return parsed.data;
}

export async function loadTours(dir: string): Promise<Map<string, Tour>> {
  const tours = new Map<string, Tour>();
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  for (const f of files) {
    const tour = await loadTourFile(path.join(dir, f));
    if (tours.has(tour.id)) throw new Error(`Duplicate tour id "${tour.id}" in ${f}`);
    tours.set(tour.id, tour);
  }
  return tours;
}
