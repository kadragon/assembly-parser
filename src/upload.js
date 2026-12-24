// Rules every uploaded transcript format shares: the size limit, label and text limits, and
// all-or-nothing error reporting by file line. The format parsers depend on this, not on each other.
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT = 10_000;
export const MAX_LABEL = 100;
const MAX_ERRORS = 20;

export const isWebvtt = (line) => /^WEBVTT(?:[ \t]|$)/.test(line);

// the speaker is written into the model input as "[name] text" and must stay one label
export function speakerError(speaker) {
  if (speaker.length > MAX_LABEL) return `speaker must be at most ${MAX_LABEL} characters`;
  if ([...speaker].some((c) => c < ' ' || '[]\x7f'.includes(c)))
    return 'speaker must not contain line breaks, control characters or brackets';
  return null;
}

/**
 * Check a whole file's size and start its problem report. `fail` records a problem at a file line,
 * `failFile` one about the whole file. `finish` throws a single error listing every problem, or
 * `empty` when there is nothing to accept; otherwise it returns { lines, duration }.
 */
export function openUpload(content, { kind, empty }) {
  if (typeof content !== 'string') throw new Error('Transcript file must be text');
  if (Buffer.byteLength(content) > MAX_UPLOAD_BYTES)
    throw new Error(`Transcript file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const errors = [];
  return {
    fail(row, message) {
      if (errors.length < MAX_ERRORS) errors.push(`line ${row}: ${message}`);
    },
    failFile(message) {
      errors.push(message);
    },
    finish(lines) {
      if (!lines.length && !errors.length) errors.push(empty);
      if (errors.length) throw new Error(`Invalid ${kind} file:\n${errors.join('\n')}`);
      // a loop, not Math.max(...lines): a large file has more cues than a call may take arguments
      return { lines, duration: lines.reduce((max, l) => Math.max(max, l.end ?? l.ts), 0) };
    },
  };
}
