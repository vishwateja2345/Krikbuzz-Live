import { describe, expect, it } from 'vitest';
import { validateField } from '../AuthDialog';

describe('login name', () => {
  it('lets "admin" sign in but still wants an address to sign up', () => {
    expect(validateField('login', 'email', 'admin')).toBeNull();
    expect(validateField('login', 'password', 'admin')).toBeNull();
    expect(validateField('signup', 'email', 'admin')).toBe('Enter a valid email address');
    expect(validateField('login', 'email', '')).toBe('Enter a valid email address');
    expect(validateField('login', 'email', 'fan@')).toBe('Enter a valid email address');
  });
});
