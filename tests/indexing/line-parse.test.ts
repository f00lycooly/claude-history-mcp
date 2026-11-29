import { describe, expect, it } from 'vitest';
import { BIG_LINE, parseLine } from '../../src/indexing/line-parse.js';
import { headHasType } from '../../src/formats/fs-util.js';
import { claudeFormat } from '../../src/formats/claude.js';

describe('headHasType', () => {
  it('accepts whitespace around the colon', () => {
    expect(headHasType('{"type": "user", "x":1', ['user', 'assistant'])).toBe(true);
    expect(headHasType('{"type" :"message"', ['message'])).toBe(true);
    expect(headHasType('{"type"\n:\t"assistant"', ['user', 'assistant'])).toBe(true);
  });

  it('rejects other keys and other values', () => {
    expect(headHasType('{"subtype":"user"', ['user'])).toBe(false);
    expect(headHasType('{"type":"system"', ['user', 'assistant'])).toBe(false);
  });
});

describe('parseLine', () => {
  it('returns the object for a well-formed line', () => {
    expect(parseLine(Buffer.from('{"type":"user"}'), claudeFormat)).toEqual({ type: 'user' });
  });

  it.each(['null', '42', '"x"', '[1]', '{oops'])('returns null for %s', (text) => {
    expect(parseLine(Buffer.from(text), claudeFormat)).toBeNull();
  });

  it('skips a big line whose head is not a message, and parses one that is', () => {
    const pad = ' '.repeat(BIG_LINE);
    expect(parseLine(Buffer.from(`{"type":"system","pad":"${pad}"}`), claudeFormat)).toBeNull();
    expect(parseLine(Buffer.from(`{"type": "user","pad":"${pad}"}`), claudeFormat)).not.toBeNull();
  });
});
