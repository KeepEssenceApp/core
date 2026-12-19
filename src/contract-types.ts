export type Schema = { [key: string]: any };

export interface ContractParam {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  schema: Schema;
  description?: string;
}

export interface ContractOperation {
  operationId: string;
  method: string;
  path: string;
  auth: "none" | "device" | "poll" | "assistant";
  tier: "save" | "read" | "manage" | null;
  tool: string | null;
  readOnly: boolean;
  /** The kind of key the operation is open to: `writer` (a key of either kind) or `analyzer`. Null: no key. */
  key: "writer" | "analyzer" | null;
  /** The switch that has to be on as well for a key to call it. */
  keySwitch: string | null;
  /** The word a call made with a key is written under in the record of that key's use. */
  keyAction: string | null;
  idempotent: boolean;
  params: ContractParam[];
  bodyType: string | null;
  bodyRequired: boolean;
  body: Schema | null;
}

export interface ContractTool {
  name: string;
  operationId: string;
  description: string;
  readOnly: boolean;
  inputSchema: Schema;
}

export interface Contract {
  version: string;
  limits: Record<string, any>;
  sharedRules: Record<string, any>;
  errorCodes: string[];
  /** The default of each switch (`x-switches`). */
  switches: Record<string, boolean>;
  steps: string[];
  enums: Record<string, string[]>;
  operations: ContractOperation[];
  tools: ContractTool[];
}
