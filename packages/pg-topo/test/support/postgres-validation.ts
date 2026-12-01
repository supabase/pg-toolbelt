import type { AnalyzeResult } from "../../src/model/types";
import type { RuntimeDiagnostic } from "./postgres/postgres-types";
import { validateWithPostgres } from "./postgres/postgres-validator";

type PostgresValidationOptions = {
  initialMigrationSql?: string;
};

type PostgresValidationResult = {
  diagnostics: RuntimeDiagnostic[];
};

export const validateAnalyzeResultWithPostgres = async (
  analyzeResult: AnalyzeResult,
  options: PostgresValidationOptions = {},
): Promise<PostgresValidationResult> => {
  const fatalCodes = new Set([
    "PARSE_ERROR",
    "DISCOVERY_ERROR",
    "CYCLE_DETECTED",
  ]);
  const hasFatal = analyzeResult.diagnostics.some((d) =>
    fatalCodes.has(d.code),
  );
  if (hasFatal || analyzeResult.ordered.length === 0) {
    return { diagnostics: [] };
  }

  return validateWithPostgres(analyzeResult.ordered, options);
};
