import { expect, test, vi } from 'vitest';
import { buildSandboxExecArgs, SANDBOX_NAME } from './sandbox.js';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/home/test'),
  },
}));

test('buildSandboxExecArgs builds a non-interactive sbx exec argv with an in-VM timeout', () => {
  const argv = buildSandboxExecArgs('bash', ['-lc', 'echo hi'], {
    cwd: '/w',
    env: { A: '1' },
  });

  expect(argv).toEqual([
    '--no-input',
    'exec',
    '-w',
    '/w',
    '-e',
    'A=1',
    SANDBOX_NAME,
    'timeout',
    '-k',
    '2',
    '15',
    'bash',
    '-lc',
    'echo hi',
  ]);
});

test('buildSandboxExecArgs honours stdin, user and custom timeout', () => {
  const argv = buildSandboxExecArgs('cat', [], {
    stdin: true,
    user: 'root',
    timeoutSeconds: 3,
  });

  expect(argv).toEqual([
    '--no-input',
    'exec',
    '-u',
    'root',
    '-i',
    SANDBOX_NAME,
    'timeout',
    '-k',
    '2',
    '3',
    'cat',
  ]);
});

test('buildSandboxExecArgs never allocates a TTY', () => {
  const argv = buildSandboxExecArgs('ls');
  expect(argv).not.toContain('-t');
  expect(argv).not.toContain('--tty');
});
