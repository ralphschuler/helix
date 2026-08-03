export async function readSseUntil(
  response: Response,
  predicate: (body: string) => boolean,
): Promise<string> {
  if (response.body === null) {
    throw new Error('Expected an SSE response body.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = '';

  try {
    while (true) {
      const result = await reader.read();

      if (result.done) {
        body += decoder.decode();
        break;
      }

      body += decoder.decode(result.value, { stream: true });

      if (predicate(body)) {
        return body;
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }

  if (!predicate(body)) {
    throw new Error(`SSE response ended before the expected data arrived: ${body}`);
  }

  return body;
}
