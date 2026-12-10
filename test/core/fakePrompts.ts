// The test adapter of the Prompts port: scripted answers, recorded calls. A prompt with no answer fails the test.
import type { Prompts } from '../../src/core/operations';

const NAMES = ['pickBranch', 'confirmStash', 'confirmForcePush', 'askRefName', 'askResetMode', 'warn'] as const;

export function fakePrompts(answers: Partial<Prompts> = {}): { prompts: Prompts; calls: [name: keyof Prompts, ...args: unknown[]][] } {
  const calls: [keyof Prompts, ...unknown[]][] = [];
  const prompts = Object.fromEntries(NAMES.map((name) => [name, (...args: unknown[]) => {
    calls.push([name, ...args]);
    const answer = answers[name] as ((...a: unknown[]) => unknown) | undefined;
    if (!answer) throw new Error(`unexpected prompt: ${name}`);
    return answer(...args);
  }])) as unknown as Prompts;
  return { prompts, calls };
}
