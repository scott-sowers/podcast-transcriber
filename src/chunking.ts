// Chunking is unchanged from the Chroma-era sync so chunk boundaries (and therefore ids) stay stable.

export function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function splitOversizedText(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = text.length;
    let found = false;

    while (end > start) {
      const candidate = text.slice(start, end);
      if (byteLength(candidate) <= maxBytes) {
        chunks.push(candidate);
        start = end;
        found = true;
        break;
      }
      end -= 1;
    }

    if (!found) {
      throw new Error(`Unable to chunk text within maxBytes=${maxBytes}`);
    }
  }

  return chunks;
}

export function chunkTranscript(markdown: string, maxBytes: number): string[] {
  if (byteLength(markdown) <= maxBytes) {
    return [markdown];
  }

  const paragraphs = markdown.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  for (const paragraph of paragraphs) {
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (byteLength(candidate) <= maxBytes) {
      current = candidate;
      continue;
    }

    if (current) {
      chunks.push(current);
      current = "";
    }

    if (byteLength(paragraph) <= maxBytes) {
      current = paragraph;
    } else {
      const split = splitOversizedText(paragraph, maxBytes);
      chunks.push(...split);
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

