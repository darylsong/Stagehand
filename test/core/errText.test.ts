import { describe, expect, it } from 'vitest';
import { errText } from '../../src/core/git';

describe('errText', () => {
  it("uses an Error's message", () => {
    expect(errText(new Error('boom'))).toBe('boom');
  });

  it("prefers a git error's trimmed stderr over its message", () => {
    const err = Object.assign(new Error('Command failed: git log'), { stderr: "fatal: bad revision 'nope'\n" });
    expect(errText(err)).toBe("fatal: bad revision 'nope'");
  });

  it('falls back to the message when stderr is blank', () => {
    expect(errText(Object.assign(new Error('Command failed'), { stderr: '  \n' }))).toBe('Command failed');
  });

  it('turns a non-Error value into text', () => {
    expect(errText('plain')).toBe('plain');
    expect(errText(42)).toBe('42');
    expect(errText(undefined)).toBe('undefined');
  });
});
