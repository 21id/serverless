export class RpcError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof RpcError) {
    const headers: Record<string, string> = {};
    if (typeof error.extra.retry_after === "number") headers["retry-after"] = String(error.extra.retry_after);
    return Response.json(
      { error: { code: error.code, message: error.message, ...error.extra } },
      { status: error.status, headers },
    );
  }
  console.error("unexpected error:", error instanceof Error ? error.stack : error);
  return Response.json({ error: { code: "internal", message: "Internal error" } }, { status: 500 });
}
