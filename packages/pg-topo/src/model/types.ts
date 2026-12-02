import type { StatementClass } from "../classify/classify-statement.ts";

export const OBJECT_KINDS = [
  "schema",
  "language",
  "extension",
  "foreign_data_wrapper",
  "foreign_server",
  "type",
  "domain",
  "collation",
  "sequence",
  "table",
  "constraint",
  "index",
  "function",
  "procedure",
  "aggregate",
  "view",
  "materialized_view",
  "trigger",
  "rule",
  "event_trigger",
  "policy",
  "publication",
  "subscription",
  "role",
] as const;

export type ObjectKind = (typeof OBJECT_KINDS)[number];

export type PhaseTag =
  | "bootstrap"
  | "pre_data"
  | "data_structures"
  | "routines"
  | "post_data"
  | "privileges";

export type StatementId = {
  filePath: string;
  statementIndex: number;
  /** Character offset (UTF-16 code units) in original source content (for line:column resolution). */
  sourceOffset?: number;
};

export interface AnalyzeOptions {
  externalProviders?: ObjectRef[];
}

export type ObjectRef = {
  kind: ObjectKind;
  schema?: string;
  name: string;
  signature?: string;
};

export type AnnotationHints = {
  phase?: PhaseTag;
  dependsOn: ObjectRef[];
  requires: ObjectRef[];
  provides: ObjectRef[];
};

/** AST facts for GRANT / REVOKE / ALTER DEFAULT PRIVILEGES. Not graph edges. */
export type PrivilegeTarget = {
  kind: "alter_default_privileges" | "grant" | "revoke";
  isGrant: boolean;
  /** FOR ROLE on ALTER DEFAULT PRIVILEGES. Empty when omitted, and on GrantStmt. */
  grantors: string[];
  /** IN SCHEMA names: on ALTER DEFAULT PRIVILEGES and on GRANT / REVOKE
   *  ON ALL … IN SCHEMA. Empty otherwise. */
  schemas: string[];
  /** `true` only on GRANT / REVOKE ON ALL … IN SCHEMA; omitted otherwise. */
  allInSchema?: true;
  /** TO / FROM roles. */
  grantees: string[];
  /** ON TABLES / SEQUENCES / FUNCTIONS / … from `objtype`. */
  objectKind: string;
  privileges: string[] | "all";
};

export type StatementNode = {
  id: StatementId;
  sql: string;
  statementClass: StatementClass;
  provides: ObjectRef[];
  requires: ObjectRef[];
  phase: PhaseTag;
  annotations: AnnotationHints;
  privilege?: PrivilegeTarget;
};

export type DiagnosticCode =
  | "PARSE_ERROR"
  | "DISCOVERY_ERROR"
  | "UNKNOWN_STATEMENT_CLASS"
  | "UNRESOLVED_DEPENDENCY"
  | "DUPLICATE_PRODUCER"
  | "CYCLE_DETECTED"
  | "CYCLE_EDGE_SKIPPED"
  | "INVALID_ANNOTATION";

export type Diagnostic = {
  code: DiagnosticCode;
  message: string;
  statementId?: StatementId;
  objectRefs?: ObjectRef[];
  suggestedFix?: string;
  details?: Record<string, unknown>;
};

export type GraphEdgeReason =
  | "requires"
  | "requires_constraint_key"
  | "requires_compatible"
  | "all_in_schema_order"
  | "default_privileges_order";

export type GraphEdge = {
  from: StatementId;
  to: StatementId;
  reason: GraphEdgeReason;
  objectRef?: ObjectRef;
};

export type GraphReport = {
  nodeCount: number;
  edges: GraphEdge[];
  cycleGroups: StatementId[][];
};

export type AnalyzeResult = {
  ordered: StatementNode[];
  diagnostics: Diagnostic[];
  graph: GraphReport;
};
