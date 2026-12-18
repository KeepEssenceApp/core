export interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
export const MISSING: string;
export function shown(r: Answer, withType?: boolean): string;
export function underAssets(path: string): boolean;
export function hasDotPart(path: string): boolean;
export function noPageThere(path: string): boolean;
export function sidesWithoutEtag(workers: Answer, here: Answer): string[];
export function judge(pair: { path: string; workers: Answer; here: Answer; page?: Answer }): {
  verdict: "same" | "meant-type" | "meant-404" | "different";
  expected?: string;
};
