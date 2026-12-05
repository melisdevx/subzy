// Supplier codes and labels are opaque strings and may equal Object.prototype keys.
export function lookupMessage(messages: Readonly<Record<string, string>>, code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(messages, code) ? messages[code] : undefined;
}
