/** Wire shapes of app files, shared by the server and the browser side of the SDK. */

export interface FileInfo {
  path: string;
  size: number;
  type: string;
  updated_at: string;
  user_id: string | null;
}

/** What `files.upload` answers: hand it to `uploadFile` in the browser. */
export interface StartedUpload {
  upload_id: string;
  expires_at: string;
  method: "PUT";
  /** One request; absent when the file goes in parts. */
  url?: string;
  headers?: Record<string, string>;
  part_size?: number;
  parts?: { number: number; url: string }[];
}

export interface FileUsage {
  enabled: boolean;
  bytes: number;
  files: number;
  downloaded_bytes: number;
  month: string;
  limits: { total_bytes: number; file_bytes: number; download_bytes: number; files: number };
}

/** Sends the bytes of a started upload straight to storage. Then call `files.complete`. */
export async function sendUpload(
  started: StartedUpload,
  data: Blob,
  options: { fetch?: (url: string, init: RequestInit) => Promise<Response>; onProgress?: (sent: number) => void } = {},
): Promise<void> {
  const send = options.fetch ?? fetch;
  const parts = started.parts ?? [{ number: 1, url: started.url! }];
  const size = started.part_size ?? data.size;
  let sent = 0;
  for (const [index, part] of parts.entries()) {
    const body = started.parts ? data.slice(index * size, (index + 1) * size) : data;
    // The signed type and disposition go with a single upload; a part carries bytes only.
    const response = await send(part.url, { method: started.method, headers: started.headers, body: started.parts ? await body.arrayBuffer() : body });
    if (!response.ok) throw new Error(`Upload failed (${response.status})`);
    options.onProgress?.((sent += body.size));
  }
}
