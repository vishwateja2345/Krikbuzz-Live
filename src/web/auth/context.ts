import { createContext, useContext } from 'react';
import type { UserDTO } from '../../shared/types';

export interface AuthApi {
  user: UserDTO | null;
  token: string | null;
  /** False until the stored token has been checked against /api/auth/me. */
  ready: boolean;
  login(email: string, password: string): Promise<UserDTO>;
  signup(input: { name: string; email: string; password: string }): Promise<UserDTO>;
  logout(): void;
  /**
   * Opens the sign-in / sign-up dialog (focus-trapped, Esc closes). Resolves true when the fan ends up signed in,
   * false when the dialog is dismissed. Resolves true immediately when already signed in.
   */
  openAuth(reason?: string): Promise<boolean>;
}

export const AuthContext = createContext<AuthApi | null>(null);

export function useAuth(): AuthApi {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth() must be used inside <AuthProvider>');
  return value;
}
