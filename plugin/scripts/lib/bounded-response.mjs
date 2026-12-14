// Enforce the limit on decoded bytes even for compressed or chunked responses.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export async function discardResponse(response) {
  try { await response?.body?.cancel(); } catch { /* Already closed or aborted. */ }
}

export async function readBoundedText(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('响应体为空');
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  const abort = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (Number(response.headers?.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('响应过大');
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('响应过大');
      text += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* Preserve the original failure. */ }
    throw err;
  } finally {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}
