import type { PapkaProject } from "./api";
const fold = (s: string) => s.toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/\\/g, "/");
export function matchingProjects(projects: PapkaProject[], filter: string): PapkaProject[] {
  const q = fold(filter.trim());
  return projects.filter(p => !q || [p.name, p.root ?? "", p.inbox].some(s => fold(s).includes(q)));
}
export function initialProject(projects: PapkaProject[], last: string | null): string | null {
  return projects.some(p => p.id === last) ? last : projects[0]?.id ?? null;
}
export function projectDestination(p: PapkaProject): string {
  return p.root ? `Входящие · ${p.root}` : `Входящие · ${p.name} (локально)`;
}
