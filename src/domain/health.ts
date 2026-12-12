export interface Health {
  readonly status: 'ok';
  readonly service: 'gentle-mcp';
}

/** The health rule: gentle-mcp is up exactly when this pure function runs. */
export function getHealth(): Health {
  return { status: 'ok', service: 'gentle-mcp' };
}
