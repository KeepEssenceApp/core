/** [the file in spec, the file here] */
export type Copy = readonly [inSpec: string, here: string];
export const COPIES: readonly Copy[];
/** `file` is the file here the line is about; `line` is what is printed. */
export function differences(specDir: string, hereDir: string, pairs?: readonly Copy[]): { file: string; line: string }[];
