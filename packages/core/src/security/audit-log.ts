import type { AuditLogDao, AuditLogEntryInput } from '../db/index.js';
import type { SecretRedactor } from './redactor.js';

export class AuditLogService {
  constructor(
    private readonly dao: AuditLogDao,
    private readonly redactor: SecretRedactor,
  ) {}

  record(input: AuditLogEntryInput): { id: number; entryHash: string } {
    const redactedSummary = this.redactor.redactText(input.actionSummary);
    let redactedArgs = input.argsRedactedJson ?? null;
    let totalRedactions = (input.redactionCount ?? 0) + redactedSummary.count;

    if (redactedArgs) {
      const res = this.redactor.redactText(redactedArgs);
      redactedArgs = res.redacted;
      totalRedactions += res.count;
    }

    return this.dao.append({
      ...input,
      actionSummary: redactedSummary.redacted,
      argsRedactedJson: redactedArgs,
      redactionCount: totalRedactions,
    });
  }

  verifyChain() {
    return this.dao.verifyChain();
  }
}
