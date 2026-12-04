// A sign-in that stopped on a sign-in page asking for another kind of code (the engine's signInUnfinished, auth_blocked)
// typed no code after the password: it opens no login breaker, gets the auth_blocked guidance, and the node shows it
// without the engine's `detected:` mark.
import { describe, expect, it } from 'vitest';
import { signInUnfinished, type SignInCodeSource } from '../../engine/src/messages.js';
import { breakerFor } from '../nodes/Playwright/execute.js';
import { GUIDANCE, guidanceFor, shownMessage } from '../nodes/Playwright/guidance.js';

const SOURCES: SignInCodeSource[] = ['totp secret', 'no totp secret', 'workflow', 'workflow, no totp secret'];
const failure = (source: SignInCodeSource) =>
  `Sign in with an authentication code: detected:mfa_other: ${signInUnfinished('sandbox:8080/acme/verify-email', "Verify it's you - Acme Partner Portal", 'Form Label "Authentication code"', 30, source)}`;

describe('a sign-in that did not finish because the site asks for another kind of code', () => {
  it('opens no login breaker, whatever the step and the Site Login have for a code', () => {
    for (const source of SOURCES) expect(breakerFor('auth_blocked', failure(source)), source).toBeUndefined();
  });

  it('gets the auth_blocked guidance, not the guidance for a missing TOTP Secret or a failed code workflow', () => {
    for (const source of SOURCES) expect(guidanceFor('auth_blocked', failure(source)), source).toBe(GUIDANCE.auth_blocked);
  });

  it('is shown without the engine mark, and says what the site asks for and what the Site Login has', () => {
    expect(shownMessage(failure('totp secret'))).toBe(
      'Sign in with an authentication code: the sign-in did not finish: the site asks for another kind of code or second factor on its sign-in page '
      + 'sandbox:8080/acme/verify-email (titled "Verify it\'s you - Acme Partner Portal"), and the code field of this step (Form Label "Authentication code") '
      + "did not show there within 30 s. This step types an authenticator app's code, made from the Site Login's TOTP Secret.",
    );
  });
});
